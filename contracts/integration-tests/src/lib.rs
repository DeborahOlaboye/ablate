//! Test fixture: a full Blend v2 deployment, a mock oracle, an OpenZeppelin
//! smart account (the exact WASM deployed on testnet and mainnet by the Smart
//! Account Kit), and the Ablate guard and policy.
//!
//! The Blend setup follows `blend-contract-sdk` 2.25.0's `BlendFixture`
//! (MIT, Copyright (c) 2025 Blend), rewritten against the vendored WASMs so
//! it runs on the same soroban-sdk major as `stellar-accounts`.

use ablate_guard::{AblateGuard, AblateGuardClient};
use ablate_policy::{AblatePolicy, AblatePolicyClient};
use ablate_types::{AblateParams, Asset, Request};
use ed25519_dalek::SigningKey;
use mock_oracle::{MockOracle, MockOracleClient};
use soroban_sdk::{
    testutils::{Address as _, BytesN as _, Ledger},
    token::{StellarAssetClient, TokenClient},
    vec,
    xdr::{
        InvokeContractArgs, ScAddress, ScSymbol, ScVal, SorobanAddressCredentials,
        SorobanAuthorizationEntry, SorobanAuthorizedFunction, SorobanAuthorizedInvocation,
        SorobanCredentials, VecM,
    },
    Address, Bytes, BytesN, Env, IntoVal, Map, String, Symbol, TryFromVal, Val, Vec,
};

pub mod blend {
    pub mod pool {
        soroban_sdk::contractimport!(file = "../vendor/blend/pool.wasm");
    }
    pub mod pool_factory {
        soroban_sdk::contractimport!(file = "../vendor/blend/pool_factory.wasm");
    }
    pub mod backstop {
        soroban_sdk::contractimport!(file = "../vendor/blend/backstop.wasm");
    }
    pub mod emitter {
        soroban_sdk::contractimport!(file = "../vendor/blend/emitter.wasm");
    }
    pub mod comet {
        soroban_sdk::contractimport!(file = "../vendor/blend/comet.wasm");
    }
}

pub mod oz {
    pub mod smart_account {
        soroban_sdk::contractimport!(file = "../vendor/openzeppelin/smart_account.wasm");
    }
    pub mod ed25519_verifier {
        soroban_sdk::contractimport!(file = "../vendor/openzeppelin/ed25519_verifier.wasm");
    }
}

use blend::{backstop, comet, emitter, pool, pool_factory};
use oz::{ed25519_verifier, smart_account};

pub const XLM_PRICE: i128 = 0_3000000; // $0.30, 7 decimals
pub const USDC_PRICE: i128 = 1_0000000; // $1.00
pub const TRIGGER_HF: u32 = 1_2000000;
pub const TARGET_HF: u32 = 1_4000000;

pub struct World<'a> {
    pub env: Env,
    pub admin: Address,
    pub xlm: Address,
    pub usdc: Address,
    pub oracle: MockOracleClient<'a>,
    pub pool: pool::Client<'a>,
    pub account: smart_account::Client<'a>,
    pub guard: AblateGuardClient<'a>,
    pub policy: AblatePolicyClient<'a>,
    pub rule_id: u32,
    nonce: core::cell::Cell<i64>,
}

fn reserve_config(index: u32, c_factor: u32, l_factor: u32) -> pool::ReserveConfig {
    pool::ReserveConfig {
        decimals: 7,
        c_factor,
        l_factor,
        util: 0_7500000,
        max_util: 0_9500000,
        r_base: 0_0100000,
        r_one: 0_0500000,
        r_two: 0_5000000,
        r_three: 1_5000000,
        reactivity: 0_0000020,
        index,
        supply_cap: 100_000_000_0000000,
        enabled: true,
    }
}

/// Deploys Blend, a pool with XLM (collateral) and USDC (borrowable)
/// reserves, a smart account that supplied 10,000 XLM and borrowed 1,500
/// USDC, and the Ablate contracts. Ablate is not installed yet.
pub fn world<'a>() -> World<'a> {
    let env = Env::default();
    env.cost_estimate().budget().reset_unlimited();
    env.ledger().set_timestamp(1_766_000_000);
    env.ledger().set_sequence_number(1_000);
    env.mock_all_auths();

    let admin = Address::generate(&env);
    let blnd = env.register_stellar_asset_contract_v2(admin.clone()).address();
    let usdc = env.register_stellar_asset_contract_v2(admin.clone()).address();
    let xlm = env.register_stellar_asset_contract_v2(admin.clone()).address();
    let blnd_admin = StellarAssetClient::new(&env, &blnd);
    let usdc_admin = StellarAssetClient::new(&env, &usdc);
    let xlm_admin = StellarAssetClient::new(&env, &xlm);

    // --- Blend protocol (BlendFixture) ---
    let emitter_id = env.register(emitter::WASM, ());
    let backstop_id = Address::generate(&env);
    let factory_id = Address::generate(&env);
    let comet_id = env.register(comet::WASM, ());
    blnd_admin.mint(&admin, &(1_000_0000000 * 2001));
    usdc_admin.mint(&admin, &(25_0000000 * 2001));
    let comet_client = comet::Client::new(&env, &comet_id);
    comet_client.init(
        &admin,
        &vec![&env, blnd.clone(), usdc.clone()],
        &vec![&env, 0_8000000, 0_2000000],
        &vec![&env, 1_000_0000000, 25_0000000],
        &0_0030000,
    );
    comet_client.join_pool(
        &199_900_0000000,
        &vec![&env, 1_000_0000000 * 2000, 25_0000000 * 2000],
        &admin,
    );
    blnd_admin.set_admin(&emitter_id);
    emitter::Client::new(&env, &emitter_id).initialize(&blnd, &backstop_id, &comet_id);
    env.register_at(
        &backstop_id,
        backstop::WASM,
        (
            comet_id.clone(),
            emitter_id.clone(),
            blnd.clone(),
            usdc.clone(),
            factory_id.clone(),
            Vec::<(Address, i128)>::new(&env),
        ),
    );
    let pool_hash = env.deployer().upload_contract_wasm(pool::WASM);
    env.register_at(
        &factory_id,
        pool_factory::WASM,
        (pool_factory::PoolInitMeta { backstop: backstop_id.clone(), blnd_id: blnd.clone(), pool_hash },),
    );
    let factory = pool_factory::Client::new(&env, &factory_id);
    let backstop_client = backstop::Client::new(&env, &backstop_id);

    // --- oracle ---
    let usd = Asset::Other(Symbol::new(&env, "USD"));
    let oracle_id = env.register(MockOracle, (admin.clone(), usd, 7u32));
    let oracle = MockOracleClient::new(&env, &oracle_id);
    oracle.set_prices(&vec![
        &env,
        (Asset::Stellar(xlm.clone()), XLM_PRICE),
        (Asset::Stellar(usdc.clone()), USDC_PRICE),
    ]);

    // --- pool ---
    let pool_id = factory.deploy(
        &admin,
        &String::from_str(&env, "Ablate demo"),
        &BytesN::<32>::random(&env),
        &oracle_id,
        &0_1000000,
        &4,
        &1_0000000,
    );
    let pool = pool::Client::new(&env, &pool_id);
    pool.queue_set_reserve(&xlm, &reserve_config(0, 0_7500000, 0_7500000));
    pool.set_reserve(&xlm);
    pool.queue_set_reserve(&usdc, &reserve_config(1, 0_9500000, 0_9500000));
    pool.set_reserve(&usdc);
    backstop_client.deposit(&admin, &pool_id, &50_000_0000000);
    pool.set_status(&3);
    pool.update_status();

    // A lender provides USDC liquidity.
    let lender = Address::generate(&env);
    usdc_admin.mint(&lender, &100_000_0000000);
    pool.submit(
        &lender,
        &lender,
        &lender,
        &vec![&env, pool::Request { address: usdc.clone(), amount: 100_000_0000000, request_type: 0 }],
    );

    // --- smart account (OpenZeppelin, owner = one Ed25519 key) ---
    let verifier_id = env.register(ed25519_verifier::WASM, ());
    let owner = SigningKey::from_bytes(&[7u8; 32]);
    let owner_pk = Bytes::from_array(&env, &owner.verifying_key().to_bytes());
    let account_id = env.register(
        smart_account::WASM,
        (
            vec![&env, smart_account::Signer::External(verifier_id, owner_pk)],
            Map::<Address, Val>::new(&env),
        ),
    );
    let account = smart_account::Client::new(&env, &account_id);

    // Borrower supplies 10,000 XLM and borrows 1,500 USDC (HF about 1.42).
    xlm_admin.mint(&account_id, &10_000_0000000);
    pool.submit(
        &account_id,
        &account_id,
        &account_id,
        &vec![
            &env,
            pool::Request { address: xlm.clone(), amount: 10_000_0000000, request_type: 2 },
            pool::Request { address: usdc.clone(), amount: 1_500_0000000, request_type: 4 },
        ],
    );

    // --- Ablate ---
    let guard_id = env.register(AblateGuard, ());
    let policy_id = env.register(AblatePolicy, (guard_id.clone(),));

    World {
        env: env.clone(),
        admin,
        xlm,
        usdc,
        oracle,
        pool,
        account,
        guard: AblateGuardClient::new(&env, &guard_id),
        policy: AblatePolicyClient::new(&env, &policy_id),
        rule_id: u32::MAX,
        nonce: core::cell::Cell::new(1),
    }
}

impl<'a> World<'a> {
    /// Installs Ablate the way the frontend does: a signer-less
    /// `CallContract(pool)` rule carrying the policy, plus a USDC allowance
    /// for the pool that caps what rescues can spend.
    pub fn install(&mut self, trigger_hf: u32, target_hf: u32, budget: i128) {
        let params = AblateParams { pool: self.pool.address.clone(), trigger_hf, target_hf };
        let mut policies = Map::<Address, Val>::new(&self.env);
        policies.set(self.policy.address.clone(), params.into_val(&self.env));
        let rule = self.account.add_context_rule(
            &smart_account::ContextRuleType::CallContract(self.pool.address.clone()),
            &String::from_str(&self.env, "Ablate"),
            &None,
            &Vec::new(&self.env),
            &policies,
        );
        self.rule_id = rule.id;
        TokenClient::new(&self.env, &self.usdc).approve(
            &self.account.address,
            &self.pool.address,
            &budget,
            &(self.env.ledger().sequence() + 100_000),
        );
    }

    pub fn set_xlm_price(&self, price: i128) {
        self.oracle.set_prices(&vec![&self.env, (Asset::Stellar(self.xlm.clone()), price)]);
    }

    pub fn repay(&self, amount: i128) -> Vec<Request> {
        vec![&self.env, Request { address: self.usdc.clone(), amount, request_type: 5 }]
    }

    pub fn usdc_balance(&self) -> i128 {
        TokenClient::new(&self.env, &self.usdc).balance(&self.account.address)
    }

    /// Replaces mocked auth with one real authorization entry for the smart
    /// account: `pool.submit_with_allowance(account, account, account,
    /// requests)`, signed by nobody (the Ablate rule has no signers).
    pub fn authorize_pool_call(&self, rule_id: u32, from: &Address, to: &Address, requests: &Vec<Request>) {
        let env = &self.env;
        let args: Vec<Val> = vec![
            env,
            from.into_val(env),
            from.into_val(env),
            to.into_val(env),
            requests.into_val(env),
        ];
        self.authorize(rule_id, &self.pool.address, "submit_with_allowance", args);
    }

    pub fn authorize(&self, rule_id: u32, contract: &Address, function: &str, args: Vec<Val>) {
        let env = &self.env;
        // A fresh nonce per entry, so a rejected replay is the policy's doing,
        // not the host's nonce check.
        let nonce = self.nonce.get();
        self.nonce.set(nonce + 1);
        let payload = smart_account::AuthPayload {
            context_rule_ids: vec![env, rule_id],
            signers: Map::new(env),
        };
        let args_xdr: std::vec::Vec<ScVal> =
            args.iter().map(|v| ScVal::try_from_val(env, &v).unwrap()).collect();
        let entry = SorobanAuthorizationEntry {
            credentials: SorobanCredentials::Address(SorobanAddressCredentials {
                address: sc_address(env, &self.account.address),
                nonce,
                signature_expiration_ledger: env.ledger().sequence() + 100,
                signature: ScVal::try_from_val(env, &IntoVal::<Env, Val>::into_val(&payload, env)).unwrap(),
            }),
            root_invocation: SorobanAuthorizedInvocation {
                function: SorobanAuthorizedFunction::ContractFn(InvokeContractArgs {
                    contract_address: sc_address(env, contract),
                    function_name: ScSymbol(function.try_into().unwrap()),
                    args: VecM::try_from(args_xdr).unwrap(),
                }),
                sub_invocations: VecM::default(),
            },
        };
        env.set_auths(&[entry]);
    }
}

pub fn sc_address(env: &Env, address: &Address) -> ScAddress {
    match ScVal::try_from_val(env, &address.to_val()).unwrap() {
        ScVal::Address(a) => a,
        _ => unreachable!(),
    }
}
