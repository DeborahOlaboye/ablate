//! Shared types for Ablate.
//!
//! The Blend and SEP-40 types below mirror the on-chain contract specs field
//! for field: Soroban encodes a `#[contracttype]` struct as a map keyed by
//! field name, so these definitions decode the values the real Blend v2 pool
//! and any SEP-40 oracle return.
#![no_std]

use soroban_sdk::{contractclient, contracttype, xdr::ToXdr, Address, BytesN, Env, Map, Symbol, Vec};

/// 7-decimal fixed point (Blend factors and Ablate health factors).
pub const SCALAR_7: i128 = 1_0000000;
/// 12-decimal fixed point (Blend v2 b_rate and d_rate).
pub const SCALAR_12: i128 = 1_000_000_000_000;

/// Blend request types that can only raise a position's health factor.
pub const REQUEST_SUPPLY_COLLATERAL: u32 = 2;
pub const REQUEST_REPAY: u32 = 5;

/// Maximum number of requests a single rescue may carry.
pub const MAX_RESCUE_REQUESTS: u32 = 4;

// ---------------------------------------------------------------------------
// Blend v2 pool types
// ---------------------------------------------------------------------------

/// A Blend pool request (`submit` / `submit_with_allowance`).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Request {
    pub address: Address,
    pub amount: i128,
    pub request_type: u32,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Positions {
    pub collateral: Map<u32, i128>,
    pub liabilities: Map<u32, i128>,
    pub supply: Map<u32, i128>,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PoolConfig {
    pub bstop_rate: u32,
    pub max_positions: u32,
    pub min_collateral: i128,
    pub oracle: Address,
    pub status: u32,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ReserveConfig {
    pub c_factor: u32,
    pub decimals: u32,
    pub enabled: bool,
    pub index: u32,
    pub l_factor: u32,
    pub max_util: u32,
    pub r_base: u32,
    pub r_one: u32,
    pub r_three: u32,
    pub r_two: u32,
    pub reactivity: u32,
    pub supply_cap: i128,
    pub util: u32,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ReserveData {
    pub b_rate: i128,
    pub b_supply: i128,
    pub backstop_credit: i128,
    pub d_rate: i128,
    pub d_supply: i128,
    pub ir_mod: i128,
    pub last_time: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Reserve {
    pub asset: Address,
    pub config: ReserveConfig,
    pub data: ReserveData,
    pub scalar: i128,
}

/// The subset of the Blend v2 pool interface Ablate uses.
#[contractclient(name = "BlendPoolClient")]
pub trait BlendPool {
    fn get_config(env: Env) -> PoolConfig;
    fn get_reserve_list(env: Env) -> Vec<Address>;
    fn get_reserve(env: Env, asset: Address) -> Reserve;
    fn get_positions(env: Env, address: Address) -> Positions;
    fn submit_with_allowance(
        env: Env,
        from: Address,
        spender: Address,
        to: Address,
        requests: Vec<Request>,
    ) -> Positions;
}

// ---------------------------------------------------------------------------
// SEP-40 oracle types
// ---------------------------------------------------------------------------

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Asset {
    Stellar(Address),
    Other(Symbol),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PriceData {
    pub price: i128,
    pub timestamp: u64,
}

#[contractclient(name = "PriceOracleClient")]
pub trait PriceOracle {
    fn decimals(env: Env) -> u32;
    fn lastprice(env: Env, asset: Asset) -> Option<PriceData>;
}

// ---------------------------------------------------------------------------
// Ablate types
// ---------------------------------------------------------------------------

/// Parameters a smart account passes when it installs the Ablate policy on a
/// `CallContract(pool)` context rule. Health factors use 7 decimals
/// (`1_1500000` is 1.15).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AblateParams {
    /// The Blend pool this rule protects. Must match the rule's context type.
    pub pool: Address,
    /// A rescue may run only while the health factor is below this value.
    pub trigger_hf: u32,
    /// A rescue may raise the health factor up to (about) this value, no higher.
    pub target_hf: u32,
}

/// What the policy stores for each protected (account, pool) pair.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AblateConfig {
    pub rule_id: u32,
    pub pool: Address,
    pub trigger_hf: u32,
    pub target_hf: u32,
}

/// A position's health as Ablate computes it, in the oracle's base unit.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Health {
    /// Collateral value after collateral factors.
    pub collateral_base: i128,
    /// Liability value after liability factors.
    pub liability_base: i128,
    /// `collateral_base / liability_base` with 7 decimals. `i128::MAX` when
    /// the position has no liabilities.
    pub hf: i128,
}

/// The outcome of a rescue, returned by the guard and emitted as an event.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RescueReport {
    pub pre_hf: i128,
    pub projected_hf: i128,
    pub post_hf: i128,
}

/// The policy functions the guard calls.
#[contractclient(name = "AblatePolicyClient")]
pub trait AblatePolicyInterface {
    fn get_config(env: Env, account: Address, pool: Address) -> AblateConfig;
    fn approve(env: Env, account: Address, pool: Address, requests: Vec<Request>);
}

/// Hash that binds a guard approval to the exact request list.
pub fn requests_hash(env: &Env, requests: &Vec<Request>) -> BytesN<32> {
    env.crypto().sha256(&requests.clone().to_xdr(env)).to_bytes()
}

/// True for request types that can only raise a position's health factor.
pub fn is_rescue_request_type(request_type: u32) -> bool {
    request_type == REQUEST_SUPPLY_COLLATERAL || request_type == REQUEST_REPAY
}
