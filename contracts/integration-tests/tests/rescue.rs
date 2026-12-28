//! Rescue flow against the real Blend v2 pool and the real OpenZeppelin smart
//! account. Every rescue below runs with genuine authorization: the smart
//! account's `__check_auth` evaluates the Ablate rule and the Ablate policy.

use ablate_policy::AblatePolicyError;
use ablate_guard::AblateGuardError;
use ablate_types::Request;
use integration_tests::{world, TARGET_HF, TRIGGER_HF};
use soroban_sdk::{testutils::Address as _, vec, Address, IntoVal, Val, Vec};

const BUDGET: i128 = 1_000_0000000;
const CRASHED_XLM: i128 = 0_2400000; // HF falls to about 1.14

fn assert_contract_error<T: core::fmt::Debug, E: core::fmt::Debug>(
    result: Result<Result<T, soroban_sdk::ConversionError>, Result<E, soroban_sdk::InvokeError>>,
    code: u32,
) {
    match result {
        Err(Ok(err)) => {
            let rendered = format!("{err:?}");
            assert!(rendered.contains(&code.to_string()), "expected error {code}, got {rendered}");
        }
        Err(Err(err)) => panic!("expected contract error {code}, got invoke error {err:?}"),
        Ok(v) => panic!("expected contract error {code}, call succeeded with {v:?}"),
    }
}

#[test]
fn healthy_position_reports_expected_health() {
    let w = world();
    let health = w.guard.health(&w.pool.address, &w.account.address);
    // 10,000 XLM * $0.30 * 0.75 = 2,250; 1,500 USDC / 0.95 = 1,578.95.
    assert!((health.collateral_base - 2_250_0000000).abs() < 10);
    assert!((health.liability_base - 1_578_9473685).abs() < 10_000);
    assert!(health.hf > 1_4200000 && health.hf < 1_4300000, "hf {}", health.hf);
}

#[test]
fn rescue_repays_just_enough_to_reach_target() {
    let mut w = world();
    w.install(TRIGGER_HF, TARGET_HF, BUDGET);
    w.set_xlm_price(CRASHED_XLM);

    let pre = w.guard.health(&w.pool.address, &w.account.address);
    assert!(pre.hf < TRIGGER_HF as i128, "pre hf {}", pre.hf);

    let amount = w.guard.quote_repay(&w.policy.address, &w.pool.address, &w.account.address, &w.usdc);
    assert!(amount > 0);
    let requests = w.repay(amount);
    let balance_before = w.usdc_balance();

    w.authorize_pool_call(w.rule_id, &w.account.address, &w.account.address, &requests);
    let report = w.guard.rescue(&w.policy.address, &w.pool.address, &w.account.address, &requests);

    assert_eq!(report.pre_hf, pre.hf);
    let target = TARGET_HF as i128;
    assert!(report.post_hf >= target - 0_0010000, "post hf {}", report.post_hf);
    assert!(report.post_hf <= target + target / 100, "post hf {}", report.post_hf);
    assert_eq!(w.usdc_balance(), balance_before - amount);
}

#[test]
fn rescue_with_collateral_top_up() {
    let mut w = world();
    w.install(TRIGGER_HF, TARGET_HF, BUDGET);
    // Grant an XLM allowance and give the account spare XLM to add.
    soroban_sdk::token::StellarAssetClient::new(&w.env, &w.xlm).mint(&w.account.address, &5_000_0000000);
    w.env.mock_all_auths();
    soroban_sdk::token::TokenClient::new(&w.env, &w.xlm).approve(
        &w.account.address,
        &w.pool.address,
        &5_000_0000000,
        &(w.env.ledger().sequence() + 100_000),
    );
    w.set_xlm_price(CRASHED_XLM);

    let amount = w.guard.quote_collateral(&w.policy.address, &w.pool.address, &w.account.address, &w.xlm);
    assert!(amount > 0);
    let requests = vec![&w.env, Request { address: w.xlm.clone(), amount, request_type: 2 }];
    w.authorize_pool_call(w.rule_id, &w.account.address, &w.account.address, &requests);
    let report = w.guard.rescue(&w.policy.address, &w.pool.address, &w.account.address, &requests);
    assert!(report.post_hf >= TARGET_HF as i128 - 0_0010000);
}

#[test]
fn healthy_position_cannot_be_rescued() {
    let mut w = world();
    w.install(TRIGGER_HF, TARGET_HF, BUDGET);
    let requests = w.repay(10_0000000);
    w.authorize_pool_call(w.rule_id, &w.account.address, &w.account.address, &requests);
    let result = w.guard.try_rescue(&w.policy.address, &w.pool.address, &w.account.address, &requests);
    assert_contract_error(result, AblateGuardError::PositionHealthy as u32);
}

#[test]
fn over_rescue_is_refused() {
    let mut w = world();
    w.install(TRIGGER_HF, TARGET_HF, BUDGET);
    w.set_xlm_price(CRASHED_XLM);
    let amount = w.guard.quote_repay(&w.policy.address, &w.pool.address, &w.account.address, &w.usdc);
    let requests = w.repay(amount * 3);
    w.authorize_pool_call(w.rule_id, &w.account.address, &w.account.address, &requests);
    let result = w.guard.try_rescue(&w.policy.address, &w.pool.address, &w.account.address, &requests);
    assert_contract_error(result, AblateGuardError::OverRescue as u32);
}

#[test]
fn guard_refuses_borrow_and_withdraw_requests() {
    let mut w = world();
    w.install(TRIGGER_HF, TARGET_HF, BUDGET);
    w.set_xlm_price(CRASHED_XLM);
    for request_type in [0u32, 1, 3, 4] {
        let requests = vec![&w.env, Request { address: w.usdc.clone(), amount: 1_0000000, request_type }];
        let result = w.guard.try_rescue(&w.policy.address, &w.pool.address, &w.account.address, &requests);
        assert_contract_error(result, AblateGuardError::ForbiddenRequest as u32);
    }
}

#[test]
fn rule_rejects_direct_pool_call_without_guard_approval() {
    let mut w = world();
    w.install(TRIGGER_HF, TARGET_HF, BUDGET);
    w.set_xlm_price(CRASHED_XLM);
    let requests = w.repay(10_0000000);
    w.authorize_pool_call(w.rule_id, &w.account.address, &w.account.address, &requests);
    let result = w.pool.try_submit_with_allowance(
        &w.account.address,
        &w.account.address,
        &w.account.address,
        &to_pool_requests(&w.env, &requests),
    );
    // The policy rejects with NotApproved (4107); the host reports it as an
    // auth failure on the pool call.
    assert!(result.is_err(), "pool call without approval must fail");
}

#[test]
fn rule_rejects_borrow_to_attacker() {
    let mut w = world();
    w.install(TRIGGER_HF, TARGET_HF, BUDGET);
    w.set_xlm_price(CRASHED_XLM);
    let attacker = Address::generate(&w.env);
    let requests = vec![&w.env, Request { address: w.usdc.clone(), amount: 100_0000000, request_type: 4 }];
    w.authorize_pool_call(w.rule_id, &w.account.address, &attacker, &requests);
    let result = w.pool.try_submit_with_allowance(
        &w.account.address,
        &w.account.address,
        &attacker,
        &to_pool_requests(&w.env, &requests),
    );
    // Rejected by the policy (ForbiddenRequest / ForeignAddress).
    assert!(result.is_err(), "borrow to attacker must fail");
}

#[test]
fn approval_is_single_use() {
    let mut w = world();
    w.install(TRIGGER_HF, TARGET_HF, BUDGET);
    w.set_xlm_price(0_2200000);
    let amount = w.guard.quote_repay(&w.policy.address, &w.pool.address, &w.account.address, &w.usdc);
    let half = w.repay(amount / 2);
    w.authorize_pool_call(w.rule_id, &w.account.address, &w.account.address, &half);
    w.guard.rescue(&w.policy.address, &w.pool.address, &w.account.address, &half);

    // Same ledger, same request list, straight to the pool: the approval was consumed.
    w.authorize_pool_call(w.rule_id, &w.account.address, &w.account.address, &half);
    let result = w.pool.try_submit_with_allowance(
        &w.account.address,
        &w.account.address,
        &w.account.address,
        &to_pool_requests(&w.env, &half),
    );
    assert!(result.is_err(), "replayed approval must fail");
}

#[test]
fn only_guard_can_approve() {
    let mut w = world();
    w.install(TRIGGER_HF, TARGET_HF, BUDGET);
    w.env.set_auths(&[]);
    let requests = w.repay(10_0000000);
    let result = w.policy.try_approve(&w.account.address, &w.pool.address, &requests);
    assert!(result.is_err());
}

#[test]
fn install_validates_thresholds() {
    let mut w = world();
    w.env.mock_all_auths();
    let pool = w.pool.address.clone();
    // target below trigger
    let bad = ablate_types::AblateParams { pool: pool.clone(), trigger_hf: 1_3000000, target_hf: 1_2000000 };
    let mut policies = soroban_sdk::Map::<Address, Val>::new(&w.env);
    policies.set(w.policy.address.clone(), bad.into_val(&w.env));
    let result = w.account.try_add_context_rule(
        &integration_tests::oz::smart_account::ContextRuleType::CallContract(pool.clone()),
        &soroban_sdk::String::from_str(&w.env, "Ablate"),
        &None,
        &Vec::new(&w.env),
        &policies,
    );
    assert!(result.is_err());
    // A valid install works and is readable.
    w.install(TRIGGER_HF, TARGET_HF, BUDGET);
    let config = w.policy.get_config(&w.account.address, &pool);
    assert_eq!(config.trigger_hf, TRIGGER_HF);
    assert_eq!(config.target_hf, TARGET_HF);
    assert_eq!(config.rule_id, w.rule_id);
}

#[test]
fn install_rejects_rule_for_another_contract() {
    let w = world();
    w.env.mock_all_auths();
    let params = ablate_types::AblateParams { pool: w.pool.address.clone(), trigger_hf: TRIGGER_HF, target_hf: TARGET_HF };
    let mut policies = soroban_sdk::Map::<Address, Val>::new(&w.env);
    policies.set(w.policy.address.clone(), params.into_val(&w.env));
    let result = w.account.try_add_context_rule(
        &integration_tests::oz::smart_account::ContextRuleType::CallContract(w.usdc.clone()),
        &soroban_sdk::String::from_str(&w.env, "Ablate"),
        &None,
        &Vec::new(&w.env),
        &policies,
    );
    assert!(result.is_err());
}

#[test]
fn removing_the_rule_uninstalls_the_policy() {
    let mut w = world();
    w.install(TRIGGER_HF, TARGET_HF, BUDGET);
    w.env.mock_all_auths();
    w.account.remove_context_rule(&w.rule_id);
    let result = w.policy.try_get_config(&w.account.address, &w.pool.address);
    assert_contract_error(result, AblatePolicyError::NotInstalled as u32);
}

#[test]
fn quote_is_zero_when_healthy() {
    let mut w = world();
    w.install(TRIGGER_HF, TARGET_HF, BUDGET);
    // HF about 1.42 is above the 1.40 target.
    assert_eq!(w.guard.quote_repay(&w.policy.address, &w.pool.address, &w.account.address, &w.usdc), 0);
}

#[test]
fn stale_price_blocks_rescue() {
    use soroban_sdk::testutils::Ledger;
    let mut w = world();
    w.install(TRIGGER_HF, TARGET_HF, BUDGET);
    w.set_xlm_price(CRASHED_XLM);
    let amount = w.guard.quote_repay(&w.policy.address, &w.pool.address, &w.account.address, &w.usdc);
    let ts = w.env.ledger().timestamp();
    w.env.ledger().set_timestamp(ts + 2 * 24 * 60 * 60);
    let requests = w.repay(amount);
    let result = w.guard.try_rescue(&w.policy.address, &w.pool.address, &w.account.address, &requests);
    assert_contract_error(result, AblateGuardError::StalePrice as u32);
}


fn to_pool_requests(env: &soroban_sdk::Env, requests: &Vec<Request>) -> Vec<integration_tests::blend::pool::Request> {
    let mut out = Vec::new(env);
    for r in requests.iter() {
        out.push_back(integration_tests::blend::pool::Request {
            address: r.address,
            amount: r.amount,
            request_type: r.request_type,
        });
    }
    out
}
