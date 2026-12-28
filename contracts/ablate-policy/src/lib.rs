//! # Ablate policy
//!
//! An OpenZeppelin smart-account policy for one job: letting a Blend borrow
//! position be rescued without handing anyone a key that can move funds.
//!
//! A smart account installs this policy on a `CallContract(pool)` context
//! rule. From then on, the rule authorizes a pool call only when all of these
//! hold:
//!
//! * the call is `submit_with_allowance`, with the account as `from`,
//!   `spender` and `to`, so funds can only move between the account and its
//!   own position;
//! * every request is `SupplyCollateral` or `Repay`, the two request types
//!   that can only raise the health factor;
//! * the Ablate guard approved this exact request list in this ledger. The
//!   guard approves only after checking the health factor is below the
//!   account's trigger and that the rescue does not overshoot its target.
//!
//! The rule can carry no signers at all. Because the guard and this policy
//! decide everything, anyone may submit a rescue: a keeper network, a friend,
//! or the user. No party can borrow, withdraw or send funds elsewhere.
//!
//! Funds are pulled through a token allowance the account grants the pool,
//! which caps the total a rescue can ever spend.
#![no_std]

use ablate_types::{
    is_rescue_request_type, requests_hash, AblateConfig, AblateParams, Request,
    MAX_RESCUE_REQUESTS,
};
use soroban_sdk::{
    auth::{Context, ContractContext},
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error,
    Address, BytesN, Env, Symbol, TryFromVal, Vec,
};
use stellar_accounts::{
    policies::Policy,
    smart_account::{ContextRule, ContextRuleType, Signer},
};

const DAY_IN_LEDGERS: u32 = 17_280;
const CONFIG_EXTEND_TO: u32 = 90 * DAY_IN_LEDGERS;
const CONFIG_EXTEND_THRESHOLD: u32 = CONFIG_EXTEND_TO - 7 * DAY_IN_LEDGERS;
const INSTANCE_EXTEND_TO: u32 = 90 * DAY_IN_LEDGERS;
const INSTANCE_EXTEND_THRESHOLD: u32 = INSTANCE_EXTEND_TO - 7 * DAY_IN_LEDGERS;

/// Lowest trigger accepted: below 1.01 a rescue would race liquidation.
pub const MIN_TRIGGER_HF: u32 = 1_0100000;
/// Highest target accepted.
pub const MAX_TARGET_HF: u32 = 5_0000000;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum AblatePolicyError {
    /// The rule's context type is not `CallContract(pool)` for the given pool.
    RuleNotForPool = 4100,
    /// Trigger or target health factor out of range, or target <= trigger.
    InvalidThresholds = 4101,
    /// This account already protects this pool with the policy.
    AlreadyInstalled = 4102,
    /// No Ablate configuration for this account and pool.
    NotInstalled = 4103,
    /// The authorized call is not `submit_with_allowance` on the pool.
    UnsupportedCall = 4104,
    /// `from`, `spender` or `to` is not the smart account.
    ForeignAddress = 4105,
    /// A request type other than SupplyCollateral or Repay, a non-positive
    /// amount, or too many requests.
    ForbiddenRequest = 4106,
    /// No guard approval for this exact request list in this ledger.
    NotApproved = 4107,
    /// The call arguments could not be decoded.
    MalformedArgs = 4108,
    /// The rule enforcing the call is not the rule the policy was installed on.
    WrongRule = 4109,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    /// The guard contract allowed to call `approve`.
    Guard,
    /// Configuration per (smart account, pool).
    Config(Address, Address),
    /// One pending approval per smart account (temporary storage).
    Approval(Address),
}

/// A guard approval, valid only in the ledger it was written.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Approval {
    pub pool: Address,
    pub requests_hash: BytesN<32>,
    pub ledger: u32,
}

#[contractevent]
#[derive(Clone, Debug)]
pub struct AblateInstalled {
    #[topic]
    pub smart_account: Address,
    #[topic]
    pub pool: Address,
    pub context_rule_id: u32,
    pub trigger_hf: u32,
    pub target_hf: u32,
}

#[contractevent]
#[derive(Clone, Debug)]
pub struct AblateThresholdsUpdated {
    #[topic]
    pub smart_account: Address,
    #[topic]
    pub pool: Address,
    pub trigger_hf: u32,
    pub target_hf: u32,
}

#[contractevent]
#[derive(Clone, Debug)]
pub struct AblateUninstalled {
    #[topic]
    pub smart_account: Address,
    #[topic]
    pub pool: Address,
    pub context_rule_id: u32,
}

#[contractevent]
#[derive(Clone, Debug)]
pub struct RescueApproved {
    #[topic]
    pub smart_account: Address,
    #[topic]
    pub pool: Address,
    pub requests_hash: BytesN<32>,
}

#[contractevent]
#[derive(Clone, Debug)]
pub struct RescueAuthorized {
    #[topic]
    pub smart_account: Address,
    #[topic]
    pub pool: Address,
    pub context_rule_id: u32,
    pub requests: Vec<Request>,
}

#[contract]
pub struct AblatePolicy;

#[contractimpl]
impl AblatePolicy {
    /// Deploys the policy bound to one guard contract.
    pub fn __constructor(e: &Env, guard: Address) {
        e.storage().instance().set(&DataKey::Guard, &guard);
    }

    /// The guard contract whose approvals this policy honours.
    pub fn guard(e: &Env) -> Address {
        bump_instance(e);
        read_guard(e)
    }

    /// Reads the configuration for a protected (account, pool) pair.
    pub fn get_config(e: &Env, account: Address, pool: Address) -> AblateConfig {
        bump_instance(e);
        read_config(e, &account, &pool)
    }

    /// Records the guard's approval of one exact rescue. Only the guard can
    /// call this; the approval is good for the current ledger only.
    pub fn approve(e: &Env, account: Address, pool: Address, requests: Vec<Request>) {
        read_guard(e).require_auth();
        // Refuse approvals for pairs the account never configured.
        read_config(e, &account, &pool);
        validate_requests(e, &requests);

        let approval = Approval {
            pool: pool.clone(),
            requests_hash: requests_hash(e, &requests),
            ledger: e.ledger().sequence(),
        };
        e.storage().temporary().set(&DataKey::Approval(account.clone()), &approval);
        RescueApproved {
            smart_account: account,
            pool,
            requests_hash: approval.requests_hash,
        }
        .publish(e);
    }

    /// Changes the trigger and target health factors. Must be authorized by
    /// the smart account (normally through its `execute`).
    pub fn update_thresholds(
        e: &Env,
        trigger_hf: u32,
        target_hf: u32,
        context_rule: ContextRule,
        smart_account: Address,
    ) {
        smart_account.require_auth();
        let pool = rule_pool(e, &context_rule);
        validate_thresholds(e, trigger_hf, target_hf);
        let mut config = read_config(e, &smart_account, &pool);
        if config.rule_id != context_rule.id {
            panic_with_error!(e, AblatePolicyError::WrongRule)
        }
        config.trigger_hf = trigger_hf;
        config.target_hf = target_hf;
        write_config(e, &smart_account, &pool, &config);
        AblateThresholdsUpdated { smart_account, pool, trigger_hf, target_hf }.publish(e);
    }
}

#[contractimpl]
impl Policy for AblatePolicy {
    type AccountParams = AblateParams;

    fn enforce(
        e: &Env,
        context: Context,
        _authenticated_signers: Vec<Signer>,
        context_rule: ContextRule,
        smart_account: Address,
    ) {
        smart_account.require_auth();

        let ContractContext { contract: pool, fn_name, args } = match context {
            Context::Contract(c) => c,
            _ => panic_with_error!(e, AblatePolicyError::UnsupportedCall),
        };

        let config = read_config(e, &smart_account, &pool);
        if config.rule_id != context_rule.id {
            panic_with_error!(e, AblatePolicyError::WrongRule)
        }
        if fn_name != Symbol::new(e, "submit_with_allowance") || args.len() != 4 {
            panic_with_error!(e, AblatePolicyError::UnsupportedCall)
        }

        for i in 0..3 {
            let addr = Address::try_from_val(e, &args.get_unchecked(i))
                .unwrap_or_else(|_| panic_with_error!(e, AblatePolicyError::MalformedArgs));
            if addr != smart_account {
                panic_with_error!(e, AblatePolicyError::ForeignAddress)
            }
        }
        let requests = Vec::<Request>::try_from_val(e, &args.get_unchecked(3))
            .unwrap_or_else(|_| panic_with_error!(e, AblatePolicyError::MalformedArgs));
        validate_requests(e, &requests);

        let key = DataKey::Approval(smart_account.clone());
        let approval: Approval = e
            .storage()
            .temporary()
            .get(&key)
            .unwrap_or_else(|| panic_with_error!(e, AblatePolicyError::NotApproved));
        if approval.pool != pool
            || approval.ledger != e.ledger().sequence()
            || approval.requests_hash != requests_hash(e, &requests)
        {
            panic_with_error!(e, AblatePolicyError::NotApproved)
        }
        // Single use.
        e.storage().temporary().remove(&key);

        RescueAuthorized {
            smart_account,
            pool,
            context_rule_id: context_rule.id,
            requests,
        }
        .publish(e);
    }

    fn install(
        e: &Env,
        install_params: AblateParams,
        context_rule: ContextRule,
        smart_account: Address,
    ) {
        smart_account.require_auth();
        if rule_pool(e, &context_rule) != install_params.pool {
            panic_with_error!(e, AblatePolicyError::RuleNotForPool)
        }
        validate_thresholds(e, install_params.trigger_hf, install_params.target_hf);
        let key = DataKey::Config(smart_account.clone(), install_params.pool.clone());
        if e.storage().persistent().has(&key) {
            panic_with_error!(e, AblatePolicyError::AlreadyInstalled)
        }
        let config = AblateConfig {
            rule_id: context_rule.id,
            pool: install_params.pool.clone(),
            trigger_hf: install_params.trigger_hf,
            target_hf: install_params.target_hf,
        };
        write_config(e, &smart_account, &install_params.pool, &config);
        AblateInstalled {
            smart_account,
            pool: install_params.pool,
            context_rule_id: context_rule.id,
            trigger_hf: install_params.trigger_hf,
            target_hf: install_params.target_hf,
        }
        .publish(e);
    }

    fn uninstall(e: &Env, context_rule: ContextRule, smart_account: Address) {
        smart_account.require_auth();
        let pool = rule_pool(e, &context_rule);
        let key = DataKey::Config(smart_account.clone(), pool.clone());
        let config: AblateConfig = e
            .storage()
            .persistent()
            .get(&key)
            .unwrap_or_else(|| panic_with_error!(e, AblatePolicyError::NotInstalled));
        if config.rule_id != context_rule.id {
            panic_with_error!(e, AblatePolicyError::WrongRule)
        }
        e.storage().persistent().remove(&key);
        e.storage().temporary().remove(&DataKey::Approval(smart_account.clone()));
        AblateUninstalled { smart_account, pool, context_rule_id: context_rule.id }.publish(e);
    }
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

fn bump_instance(e: &Env) {
    e.storage().instance().extend_ttl(INSTANCE_EXTEND_THRESHOLD, INSTANCE_EXTEND_TO);
}

fn read_guard(e: &Env) -> Address {
    e.storage().instance().get(&DataKey::Guard).expect("guard is set in the constructor")
}

fn read_config(e: &Env, account: &Address, pool: &Address) -> AblateConfig {
    let key = DataKey::Config(account.clone(), pool.clone());
    let config: AblateConfig = e
        .storage()
        .persistent()
        .get(&key)
        .unwrap_or_else(|| panic_with_error!(e, AblatePolicyError::NotInstalled));
    e.storage().persistent().extend_ttl(&key, CONFIG_EXTEND_THRESHOLD, CONFIG_EXTEND_TO);
    config
}

fn write_config(e: &Env, account: &Address, pool: &Address, config: &AblateConfig) {
    let key = DataKey::Config(account.clone(), pool.clone());
    e.storage().persistent().set(&key, config);
    e.storage().persistent().extend_ttl(&key, CONFIG_EXTEND_THRESHOLD, CONFIG_EXTEND_TO);
}

fn rule_pool(e: &Env, context_rule: &ContextRule) -> Address {
    match &context_rule.context_type {
        ContextRuleType::CallContract(pool) => pool.clone(),
        _ => panic_with_error!(e, AblatePolicyError::RuleNotForPool),
    }
}

fn validate_thresholds(e: &Env, trigger_hf: u32, target_hf: u32) {
    if trigger_hf < MIN_TRIGGER_HF || target_hf <= trigger_hf || target_hf > MAX_TARGET_HF {
        panic_with_error!(e, AblatePolicyError::InvalidThresholds)
    }
}

fn validate_requests(e: &Env, requests: &Vec<Request>) {
    if requests.is_empty() || requests.len() > MAX_RESCUE_REQUESTS {
        panic_with_error!(e, AblatePolicyError::ForbiddenRequest)
    }
    for request in requests.iter() {
        if !is_rescue_request_type(request.request_type) || request.amount <= 0 {
            panic_with_error!(e, AblatePolicyError::ForbiddenRequest)
        }
    }
}

#[cfg(test)]
mod test;
