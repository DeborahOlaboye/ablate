//! # Ablate guard
//!
//! The entry point for rescuing a Blend borrow position.
//!
//! `rescue` reads the position and oracle prices, refuses unless the health
//! factor is below the account's trigger, projects the effect of the
//! requested repay / supply-collateral requests, refuses if that would push
//! the health factor more than 1% past the account's target, asks the Ablate
//! policy to approve that exact request list, and only then calls the pool.
//! After the pool call it re-reads the position and requires that health
//! improved.
//!
//! The guard holds no funds and no state. It can be called by anyone: the
//! policy on the user's smart account is what makes the guard's checks
//! binding.
#![no_std]

use ablate_types::{
    is_rescue_request_type, AblatePolicyClient, Asset, BlendPoolClient, Health,
    PriceOracleClient, RescueReport, Request, MAX_RESCUE_REQUESTS, REQUEST_REPAY,
    REQUEST_SUPPLY_COLLATERAL, SCALAR_12, SCALAR_7,
};
use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error,
    Address, Env, Map, Vec,
};

/// Prices older than this are refused (matches Blend's own limit).
pub const MAX_PRICE_AGE_SECONDS: u64 = 24 * 60 * 60;
/// A rescue may overshoot the target health factor by at most this much
/// (basis points of the target), to absorb interest accrued between quote and
/// execution.
pub const OVERSHOOT_BPS: i128 = 100;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum AblateGuardError {
    /// The health factor is at or above the account's trigger.
    PositionHealthy = 4200,
    /// The requests would push health past the target plus tolerance.
    OverRescue = 4201,
    /// The position has no liabilities to protect.
    NoLiabilities = 4202,
    /// The oracle price is older than `MAX_PRICE_AGE_SECONDS`.
    StalePrice = 4203,
    /// The oracle has no price for a reserve in the position.
    MissingPrice = 4204,
    /// A request names an asset that is not a reserve of the pool.
    UnknownReserve = 4205,
    /// A request type other than SupplyCollateral or Repay, a non-positive
    /// amount, or too many requests.
    ForbiddenRequest = 4206,
    /// The requests would not raise the health factor.
    NotImproved = 4207,
}

/// Per-reserve figures used to compute and project health.
#[contracttype]
#[derive(Clone, Debug)]
struct Line {
    decimals: u32,
    c_factor: i128,
    l_factor: i128,
    price: i128,
    /// Collateral held, in asset units.
    collateral: i128,
    /// Debt owed, in asset units.
    liability: i128,
}

#[contractevent]
#[derive(Clone, Debug)]
pub struct Rescued {
    #[topic]
    pub smart_account: Address,
    #[topic]
    pub pool: Address,
    pub pre_hf: i128,
    pub projected_hf: i128,
    pub post_hf: i128,
    pub requests: Vec<Request>,
}

#[contract]
pub struct AblateGuard;

#[contractimpl]
impl AblateGuard {
    /// The current health of `account`'s position in `pool`.
    pub fn health(e: Env, pool: Address, account: Address) -> Health {
        let book = load_book(&e, &pool, &account);
        health_of(&book)
    }

    /// How much of `asset` to repay to bring the position back to its target
    /// health factor. Zero when the position is already at or above target.
    pub fn quote_repay(e: Env, policy: Address, pool: Address, account: Address, asset: Address) -> i128 {
        let config = AblatePolicyClient::new(&e, &policy).get_config(&account, &pool);
        let book = load_book(&e, &pool, &account);
        let health = health_of(&book);
        let target = config.target_hf as i128;
        if health.liability_base == 0 || health.hf >= target {
            return 0;
        }
        let index = reserve_index(&e, &pool, &asset);
        let line = book.get(index).unwrap_or_else(|| reserve_line(&e, &pool, &asset));
        // Liability value that must go: liab - coll / target.
        let excess = health.liability_base - mul_div_floor(health.collateral_base, SCALAR_7, target);
        if excess <= 0 {
            return 0;
        }
        // value = amount * price / 10^dec * SCALAR_7 / l_factor, solved for amount.
        let amount = mul_div_ceil(
            mul_div_ceil(excess, line.l_factor, SCALAR_7),
            pow10(line.decimals),
            line.price,
        );
        amount.min(line.liability)
    }

    /// How much of `asset` to add as collateral to bring the position back to
    /// its target health factor. Zero when already at or above target.
    pub fn quote_collateral(
        e: Env,
        policy: Address,
        pool: Address,
        account: Address,
        asset: Address,
    ) -> i128 {
        let config = AblatePolicyClient::new(&e, &policy).get_config(&account, &pool);
        let book = load_book(&e, &pool, &account);
        let health = health_of(&book);
        let target = config.target_hf as i128;
        if health.liability_base == 0 || health.hf >= target {
            return 0;
        }
        let index = reserve_index(&e, &pool, &asset);
        let line = book.get(index).unwrap_or_else(|| reserve_line(&e, &pool, &asset));
        if line.c_factor == 0 {
            return 0;
        }
        let shortfall = mul_div_ceil(health.liability_base, target, SCALAR_7) - health.collateral_base;
        if shortfall <= 0 {
            return 0;
        }
        mul_div_ceil(
            mul_div_ceil(shortfall, SCALAR_7, line.c_factor),
            pow10(line.decimals),
            line.price,
        )
    }

    /// Runs a rescue. See the crate docs for the checks.
    pub fn rescue(
        e: Env,
        policy: Address,
        pool: Address,
        account: Address,
        requests: Vec<Request>,
    ) -> RescueReport {
        if requests.is_empty() || requests.len() > MAX_RESCUE_REQUESTS {
            panic_with_error!(&e, AblateGuardError::ForbiddenRequest)
        }
        for request in requests.iter() {
            if !is_rescue_request_type(request.request_type) || request.amount <= 0 {
                panic_with_error!(&e, AblateGuardError::ForbiddenRequest)
            }
        }

        let policy_client = AblatePolicyClient::new(&e, &policy);
        let config = policy_client.get_config(&account, &pool);

        let mut book = load_book(&e, &pool, &account);
        let pre = health_of(&book);
        if pre.liability_base == 0 {
            panic_with_error!(&e, AblateGuardError::NoLiabilities)
        }
        if pre.hf >= config.trigger_hf as i128 {
            panic_with_error!(&e, AblateGuardError::PositionHealthy)
        }

        // Project the requests onto the book.
        for request in requests.iter() {
            let index = reserve_index(&e, &pool, &request.address);
            let mut line = book.get(index).unwrap_or_else(|| reserve_line(&e, &pool, &request.address));
            match request.request_type {
                REQUEST_REPAY => {
                    line.liability = (line.liability - request.amount).max(0);
                }
                REQUEST_SUPPLY_COLLATERAL => {
                    line.collateral += request.amount;
                }
                _ => panic_with_error!(&e, AblateGuardError::ForbiddenRequest),
            }
            book.set(index, line);
        }
        let projected = health_of(&book);
        if projected.hf <= pre.hf {
            panic_with_error!(&e, AblateGuardError::NotImproved)
        }
        let target = config.target_hf as i128;
        let ceiling = target + target * OVERSHOOT_BPS / 10_000;
        if projected.hf > ceiling {
            panic_with_error!(&e, AblateGuardError::OverRescue)
        }

        policy_client.approve(&account, &pool, &requests);
        BlendPoolClient::new(&e, &pool).submit_with_allowance(&account, &account, &account, &requests);

        let post = health_of(&load_book(&e, &pool, &account));
        if post.hf <= pre.hf {
            panic_with_error!(&e, AblateGuardError::NotImproved)
        }

        let report = RescueReport { pre_hf: pre.hf, projected_hf: projected.hf, post_hf: post.hf };
        Rescued {
            smart_account: account,
            pool,
            pre_hf: pre.hf,
            projected_hf: projected.hf,
            post_hf: post.hf,
            requests,
        }
        .publish(&e);
        report
    }
}

// ---------------------------------------------------------------------------
// position math
// ---------------------------------------------------------------------------

/// Loads every reserve the account has collateral or debt in, keyed by
/// reserve index.
fn load_book(e: &Env, pool: &Address, account: &Address) -> Map<u32, Line> {
    let client = BlendPoolClient::new(e, pool);
    let positions = client.get_positions(account);
    let reserves = client.get_reserve_list();
    let oracle = PriceOracleClient::new(e, &client.get_config().oracle);

    let mut book: Map<u32, Line> = Map::new(e);
    for (index, b_tokens) in positions.collateral.iter() {
        let asset = reserve_at(e, &reserves, index);
        let (mut line, b_rate, _) = line_for(e, &client, &oracle, &asset);
        line.collateral = mul_div_floor(b_tokens, b_rate, SCALAR_12);
        book.set(index, line);
    }
    for (index, d_tokens) in positions.liabilities.iter() {
        let asset = reserve_at(e, &reserves, index);
        let (mut line, _, d_rate) = match book.get(index) {
            // Same reserve as a collateral line: reuse its price and factors,
            // but d_rate still comes from the reserve.
            Some(existing) => {
                let reserve = client.get_reserve(&asset);
                (existing, reserve.data.b_rate, reserve.data.d_rate)
            }
            None => line_for(e, &client, &oracle, &asset),
        };
        line.liability = mul_div_ceil(d_tokens, d_rate, SCALAR_12);
        book.set(index, line);
    }
    book
}

/// A zero-balance line for a reserve the account does not hold yet.
fn reserve_line(e: &Env, pool: &Address, asset: &Address) -> Line {
    let client = BlendPoolClient::new(e, pool);
    let oracle = PriceOracleClient::new(e, &client.get_config().oracle);
    line_for(e, &client, &oracle, asset).0
}

/// Reads a reserve's factors and its oracle price. Returns the line plus the
/// reserve's `b_rate` and `d_rate`.
fn line_for(
    e: &Env,
    client: &BlendPoolClient,
    oracle: &PriceOracleClient,
    asset: &Address,
) -> (Line, i128, i128) {
    let reserve = client.get_reserve(asset);
    let price = oracle
        .lastprice(&Asset::Stellar(asset.clone()))
        .unwrap_or_else(|| panic_with_error!(e, AblateGuardError::MissingPrice));
    if price.price <= 0 {
        panic_with_error!(e, AblateGuardError::MissingPrice)
    }
    if price.timestamp + MAX_PRICE_AGE_SECONDS < e.ledger().timestamp() {
        panic_with_error!(e, AblateGuardError::StalePrice)
    }
    let line = Line {
        decimals: reserve.config.decimals,
        c_factor: reserve.config.c_factor as i128,
        l_factor: reserve.config.l_factor as i128,
        price: price.price,
        collateral: 0,
        liability: 0,
    };
    (line, reserve.data.b_rate, reserve.data.d_rate)
}

fn reserve_at(e: &Env, reserves: &Vec<Address>, index: u32) -> Address {
    reserves
        .get(index)
        .unwrap_or_else(|| panic_with_error!(e, AblateGuardError::UnknownReserve))
}

fn reserve_index(e: &Env, pool: &Address, asset: &Address) -> u32 {
    let reserves = BlendPoolClient::new(e, pool).get_reserve_list();
    reserves
        .first_index_of(asset)
        .unwrap_or_else(|| panic_with_error!(e, AblateGuardError::UnknownReserve))
}

/// Health factor the same way Blend values a position: collateral weighted
/// down by `c_factor`, liabilities weighted up by `1 / l_factor`.
fn health_of(book: &Map<u32, Line>) -> Health {
    let mut collateral_base = 0i128;
    let mut liability_base = 0i128;
    for (_, line) in book.iter() {
        if line.collateral > 0 {
            let value = mul_div_floor(line.collateral, line.price, pow10(line.decimals));
            collateral_base += mul_div_floor(value, line.c_factor, SCALAR_7);
        }
        if line.liability > 0 && line.l_factor > 0 {
            let value = mul_div_ceil(line.liability, line.price, pow10(line.decimals));
            liability_base += mul_div_ceil(value, SCALAR_7, line.l_factor);
        }
    }
    let hf = if liability_base == 0 {
        i128::MAX
    } else {
        mul_div_floor(collateral_base, SCALAR_7, liability_base)
    };
    Health { collateral_base, liability_base, hf }
}

fn pow10(decimals: u32) -> i128 {
    10i128.pow(decimals)
}

fn mul_div_floor(a: i128, b: i128, c: i128) -> i128 {
    a.checked_mul(b).expect("overflow") / c
}

fn mul_div_ceil(a: i128, b: i128, c: i128) -> i128 {
    let product = a.checked_mul(b).expect("overflow");
    let q = product / c;
    if product % c != 0 && (product > 0) == (c > 0) {
        q + 1
    } else {
        q
    }
}

#[cfg(test)]
mod test;
