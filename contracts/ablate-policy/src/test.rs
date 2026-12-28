extern crate std;

use super::*;
use soroban_sdk::{
    auth::{Context, ContractContext},
    testutils::{Address as _, Ledger},
    vec, Address, Env, IntoVal, String, Symbol, Val, Vec,
};
use stellar_accounts::smart_account::{ContextRule, ContextRuleType};

struct Setup<'a> {
    env: Env,
    guard: Address,
    account: Address,
    pool: Address,
    policy: AblatePolicyClient<'a>,
}

fn setup<'a>() -> Setup<'a> {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_sequence_number(500);
    let guard = Address::generate(&env);
    let account = Address::generate(&env);
    let pool = Address::generate(&env);
    let id = env.register(AblatePolicy, (guard.clone(),));
    let policy = AblatePolicyClient::new(&env, &id);
    Setup { env, guard, account, pool, policy }
}

fn rule(env: &Env, id: u32, target: &Address) -> ContextRule {
    ContextRule {
        id,
        context_type: ContextRuleType::CallContract(target.clone()),
        name: String::from_str(env, "Ablate"),
        signers: Vec::new(env),
        signer_ids: Vec::new(env),
        policies: Vec::new(env),
        policy_ids: Vec::new(env),
        valid_until: None,
    }
}

fn params(s: &Setup, trigger_hf: u32, target_hf: u32) -> AblateParams {
    AblateParams { pool: s.pool.clone(), trigger_hf, target_hf }
}

fn repay(env: &Env, amount: i128) -> Vec<Request> {
    vec![env, Request { address: Address::generate(env), amount, request_type: 5 }]
}

fn pool_call(s: &Setup, fn_name: &str, from: &Address, to: &Address, requests: &Vec<Request>) -> Context {
    let args: Vec<Val> = vec![
        &s.env,
        from.into_val(&s.env),
        from.into_val(&s.env),
        to.into_val(&s.env),
        requests.into_val(&s.env),
    ];
    Context::Contract(ContractContext {
        contract: s.pool.clone(),
        fn_name: Symbol::new(&s.env, fn_name),
        args,
    })
}

fn installed<'a>() -> Setup<'a> {
    let s = setup();
    s.policy.install(&params(&s, 1_2000000, 1_4000000), &rule(&s.env, 3, &s.pool), &s.account);
    s
}

fn error_of<T: core::fmt::Debug>(r: Result<T, Result<soroban_sdk::Error, soroban_sdk::InvokeError>>) -> soroban_sdk::Error {
    match r {
        Err(Ok(e)) => e,
        other => panic!("expected a contract error, got {other:?}"),
    }
}

fn code(e: AblatePolicyError) -> soroban_sdk::Error {
    soroban_sdk::Error::from_contract_error(e as u32)
}

#[test]
fn install_stores_config() {
    let s = installed();
    let config = s.policy.get_config(&s.account, &s.pool);
    assert_eq!(config.rule_id, 3);
    assert_eq!(config.trigger_hf, 1_2000000);
    assert_eq!(config.target_hf, 1_4000000);
    assert_eq!(s.policy.guard(), s.guard);
}

#[test]
fn install_rejects_bad_thresholds() {
    let s = setup();
    let r = rule(&s.env, 1, &s.pool);
    for (trigger, target) in [(1_0000000, 1_4000000), (1_3000000, 1_3000000), (1_3000000, 1_2000000), (1_2000000, 6_0000000)] {
        let err = error_of(s.policy.try_install(&params(&s, trigger, target), &r, &s.account));
        assert_eq!(err, code(AblatePolicyError::InvalidThresholds));
    }
}

#[test]
fn install_rejects_rule_for_other_contract() {
    let s = setup();
    let other = Address::generate(&s.env);
    let err = error_of(s.policy.try_install(&params(&s, 1_2000000, 1_4000000), &rule(&s.env, 1, &other), &s.account));
    assert_eq!(err, code(AblatePolicyError::RuleNotForPool));

    let mut default_rule = rule(&s.env, 1, &s.pool);
    default_rule.context_type = ContextRuleType::Default;
    let err = error_of(s.policy.try_install(&params(&s, 1_2000000, 1_4000000), &default_rule, &s.account));
    assert_eq!(err, code(AblatePolicyError::RuleNotForPool));
}

#[test]
fn install_twice_fails() {
    let s = installed();
    let err = error_of(s.policy.try_install(&params(&s, 1_2000000, 1_4000000), &rule(&s.env, 4, &s.pool), &s.account));
    assert_eq!(err, code(AblatePolicyError::AlreadyInstalled));
}

#[test]
fn approve_then_enforce_consumes_approval() {
    let s = installed();
    let requests = repay(&s.env, 100);
    s.policy.approve(&s.account, &s.pool, &requests);
    let ctx = pool_call(&s, "submit_with_allowance", &s.account, &s.account, &requests);
    s.policy.enforce(&ctx, &Vec::new(&s.env), &rule(&s.env, 3, &s.pool), &s.account);

    let err = error_of(s.policy.try_enforce(&ctx, &Vec::new(&s.env), &rule(&s.env, 3, &s.pool), &s.account));
    assert_eq!(err, code(AblatePolicyError::NotApproved));
}

#[test]
fn approval_expires_after_its_ledger() {
    let s = installed();
    let requests = repay(&s.env, 100);
    s.policy.approve(&s.account, &s.pool, &requests);
    s.env.ledger().set_sequence_number(501);
    let ctx = pool_call(&s, "submit_with_allowance", &s.account, &s.account, &requests);
    let err = error_of(s.policy.try_enforce(&ctx, &Vec::new(&s.env), &rule(&s.env, 3, &s.pool), &s.account));
    assert_eq!(err, code(AblatePolicyError::NotApproved));
}

#[test]
fn enforce_rejects_different_requests() {
    let s = installed();
    s.policy.approve(&s.account, &s.pool, &repay(&s.env, 100));
    let ctx = pool_call(&s, "submit_with_allowance", &s.account, &s.account, &repay(&s.env, 101));
    let err = error_of(s.policy.try_enforce(&ctx, &Vec::new(&s.env), &rule(&s.env, 3, &s.pool), &s.account));
    assert_eq!(err, code(AblatePolicyError::NotApproved));
}

#[test]
fn enforce_rejects_foreign_recipient() {
    let s = installed();
    let requests = repay(&s.env, 100);
    s.policy.approve(&s.account, &s.pool, &requests);
    let attacker = Address::generate(&s.env);
    let ctx = pool_call(&s, "submit_with_allowance", &s.account, &attacker, &requests);
    let err = error_of(s.policy.try_enforce(&ctx, &Vec::new(&s.env), &rule(&s.env, 3, &s.pool), &s.account));
    assert_eq!(err, code(AblatePolicyError::ForeignAddress));
}

#[test]
fn enforce_rejects_other_functions() {
    let s = installed();
    let requests = repay(&s.env, 100);
    s.policy.approve(&s.account, &s.pool, &requests);
    let ctx = pool_call(&s, "submit", &s.account, &s.account, &requests);
    let err = error_of(s.policy.try_enforce(&ctx, &Vec::new(&s.env), &rule(&s.env, 3, &s.pool), &s.account));
    assert_eq!(err, code(AblatePolicyError::UnsupportedCall));
}

#[test]
fn enforce_rejects_borrow_and_withdraw() {
    let s = installed();
    for request_type in [0u32, 1, 3, 4] {
        let requests = vec![&s.env, Request { address: Address::generate(&s.env), amount: 1, request_type }];
        let ctx = pool_call(&s, "submit_with_allowance", &s.account, &s.account, &requests);
        let err = error_of(s.policy.try_enforce(&ctx, &Vec::new(&s.env), &rule(&s.env, 3, &s.pool), &s.account));
        assert_eq!(err, code(AblatePolicyError::ForbiddenRequest));
    }
}

#[test]
fn enforce_rejects_wrong_rule() {
    let s = installed();
    let requests = repay(&s.env, 100);
    s.policy.approve(&s.account, &s.pool, &requests);
    let ctx = pool_call(&s, "submit_with_allowance", &s.account, &s.account, &requests);
    let err = error_of(s.policy.try_enforce(&ctx, &Vec::new(&s.env), &rule(&s.env, 9, &s.pool), &s.account));
    assert_eq!(err, code(AblatePolicyError::WrongRule));
}

#[test]
fn approve_requires_installed_pair_and_valid_requests() {
    let s = setup();
    let err = error_of(s.policy.try_approve(&s.account, &s.pool, &repay(&s.env, 100)));
    assert_eq!(err, code(AblatePolicyError::NotInstalled));

    let s = installed();
    let err = error_of(s.policy.try_approve(&s.account, &s.pool, &repay(&s.env, 0)));
    assert_eq!(err, code(AblatePolicyError::ForbiddenRequest));
    let err = error_of(s.policy.try_approve(&s.account, &s.pool, &Vec::new(&s.env)));
    assert_eq!(err, code(AblatePolicyError::ForbiddenRequest));
}

#[test]
fn approve_requires_guard_auth() {
    let s = installed();
    s.env.set_auths(&[]);
    assert!(s.policy.try_approve(&s.account, &s.pool, &repay(&s.env, 100)).is_err());
}

#[test]
fn update_thresholds_and_uninstall() {
    let s = installed();
    s.policy.update_thresholds(&1_1000000, &1_5000000, &rule(&s.env, 3, &s.pool), &s.account);
    let config = s.policy.get_config(&s.account, &s.pool);
    assert_eq!((config.trigger_hf, config.target_hf), (1_1000000, 1_5000000));

    let err = error_of(s.policy.try_uninstall(&rule(&s.env, 8, &s.pool), &s.account));
    assert_eq!(err, code(AblatePolicyError::WrongRule));

    s.policy.uninstall(&rule(&s.env, 3, &s.pool), &s.account);
    let err = error_of(s.policy.try_get_config(&s.account, &s.pool));
    assert_eq!(err, code(AblatePolicyError::NotInstalled));
}
