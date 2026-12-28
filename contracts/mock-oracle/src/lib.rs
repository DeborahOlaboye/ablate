//! # Mock oracle (demo only)
//!
//! A minimal SEP-40 oracle whose admin sets prices. Ablate's testnet demo
//! points its own Blend pool at this contract so a judge can crash the
//! collateral price and watch a rescue happen. It is not a price feed:
//! production pools use Reflector, RedStone, Pyth or Chainlink.
#![no_std]

use ablate_types::{Asset, PriceData};
use soroban_sdk::{contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error, Address, Env, Vec};

const DAY_IN_LEDGERS: u32 = 17_280;
const EXTEND_TO: u32 = 60 * DAY_IN_LEDGERS;
const EXTEND_THRESHOLD: u32 = EXTEND_TO - 7 * DAY_IN_LEDGERS;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum MockOracleError {
    NonPositivePrice = 4300,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Admin,
    Decimals,
    Base,
    Assets,
    Price(Asset),
}

#[contractevent]
#[derive(Clone, Debug)]
pub struct PriceSet {
    #[topic]
    pub asset: Asset,
    pub price: i128,
    pub timestamp: u64,
}

#[contract]
pub struct MockOracle;

#[contractimpl]
impl MockOracle {
    pub fn __constructor(e: Env, admin: Address, base: Asset, decimals: u32) {
        e.storage().instance().set(&DataKey::Admin, &admin);
        e.storage().instance().set(&DataKey::Base, &base);
        e.storage().instance().set(&DataKey::Decimals, &decimals);
        e.storage().instance().set(&DataKey::Assets, &Vec::<Asset>::new(&e));
    }

    pub fn admin(e: Env) -> Address {
        e.storage().instance().get(&DataKey::Admin).unwrap()
    }

    /// Sets prices, stamped with the current ledger time.
    pub fn set_prices(e: Env, prices: Vec<(Asset, i128)>) {
        Self::admin(e.clone()).require_auth();
        let timestamp = e.ledger().timestamp();
        let mut assets: Vec<Asset> = e.storage().instance().get(&DataKey::Assets).unwrap();
        for (asset, price) in prices.iter() {
            if price <= 0 {
                panic_with_error!(&e, MockOracleError::NonPositivePrice)
            }
            let key = DataKey::Price(asset.clone());
            e.storage().persistent().set(&key, &PriceData { price, timestamp });
            e.storage().persistent().extend_ttl(&key, EXTEND_THRESHOLD, EXTEND_TO);
            if !assets.contains(&asset) {
                assets.push_back(asset.clone());
            }
            PriceSet { asset, price, timestamp }.publish(&e);
        }
        e.storage().instance().set(&DataKey::Assets, &assets);
        e.storage().instance().extend_ttl(EXTEND_THRESHOLD, EXTEND_TO);
    }

    // ---- SEP-40 read interface ----

    pub fn base(e: Env) -> Asset {
        e.storage().instance().get(&DataKey::Base).unwrap()
    }

    pub fn assets(e: Env) -> Vec<Asset> {
        e.storage().instance().get(&DataKey::Assets).unwrap()
    }

    pub fn decimals(e: Env) -> u32 {
        e.storage().instance().get(&DataKey::Decimals).unwrap()
    }

    pub fn resolution(_e: Env) -> u32 {
        300
    }

    pub fn lastprice(e: Env, asset: Asset) -> Option<PriceData> {
        e.storage().persistent().get(&DataKey::Price(asset))
    }

    pub fn price(e: Env, asset: Asset, _timestamp: u64) -> Option<PriceData> {
        Self::lastprice(e, asset)
    }

    pub fn prices(e: Env, asset: Asset, _records: u32) -> Option<Vec<PriceData>> {
        Self::lastprice(e.clone(), asset).map(|p| Vec::from_array(&e, [p]))
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::{testutils::{Address as _, Ledger}, Symbol};

    #[test]
    fn admin_sets_and_reads_prices() {
        let e = Env::default();
        e.mock_all_auths();
        e.ledger().set_timestamp(1_000);
        let admin = Address::generate(&e);
        let usd = Asset::Other(Symbol::new(&e, "USD"));
        let id = e.register(MockOracle, (admin.clone(), usd.clone(), 7u32));
        let client = MockOracleClient::new(&e, &id);
        let xlm = Asset::Stellar(Address::generate(&e));

        assert_eq!(client.lastprice(&xlm), None);
        client.set_prices(&Vec::from_array(&e, [(xlm.clone(), 3_000_000i128)]));
        assert_eq!(client.lastprice(&xlm), Some(PriceData { price: 3_000_000, timestamp: 1_000 }));
        assert_eq!(client.decimals(), 7);
        assert_eq!(client.base(), usd);
        assert_eq!(client.assets().len(), 1);
    }

    #[test]
    #[should_panic(expected = "Error(Contract, #4300)")]
    fn rejects_non_positive_price() {
        let e = Env::default();
        e.mock_all_auths();
        let admin = Address::generate(&e);
        let usd = Asset::Other(Symbol::new(&e, "USD"));
        let id = e.register(MockOracle, (admin, usd, 7u32));
        let client = MockOracleClient::new(&e, &id);
        let xlm = Asset::Stellar(Address::generate(&e));
        client.set_prices(&Vec::from_array(&e, [(xlm, 0i128)]));
    }
}
