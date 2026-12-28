extern crate std;

use super::*;
use soroban_sdk::{Env, Map};

fn line(collateral: i128, liability: i128, price: i128, c: i128, l: i128) -> Line {
    Line { decimals: 7, c_factor: c, l_factor: l, price, collateral, liability }
}

#[test]
fn rounding_helpers() {
    assert_eq!(mul_div_floor(10, 3, 4), 7);
    assert_eq!(mul_div_ceil(10, 3, 4), 8);
    assert_eq!(mul_div_ceil(12, 1, 4), 3);
    assert_eq!(mul_div_ceil(-10, 3, 4), -7);
}

#[test]
#[should_panic(expected = "overflow")]
fn mul_div_detects_overflow() {
    mul_div_floor(i128::MAX, 2, 1);
}

#[test]
fn health_matches_blend_weighting() {
    let e = Env::default();
    let mut book: Map<u32, Line> = Map::new(&e);
    // 10,000 XLM at $0.30, c_factor 0.75 -> 2,250 weighted collateral.
    book.set(0, line(10_000_0000000, 0, 0_3000000, 0_7500000, 0_7500000));
    // 1,500 USDC at $1.00, l_factor 0.95 -> 1,578.947... weighted liability.
    book.set(1, line(0, 1_500_0000000, 1_0000000, 0_9500000, 0_9500000));
    let h = health_of(&book);
    assert_eq!(h.collateral_base, 2_250_0000000);
    assert_eq!(h.liability_base, 1_578_9473685);
    assert_eq!(h.hf, 1_4249999);
}

#[test]
fn health_without_debt_is_max() {
    let e = Env::default();
    let mut book: Map<u32, Line> = Map::new(&e);
    book.set(0, line(1_0000000, 0, 1_0000000, 0_7500000, 0_7500000));
    assert_eq!(health_of(&book).hf, i128::MAX);
}

#[test]
fn liabilities_round_up_collateral_rounds_down() {
    let e = Env::default();
    let mut book: Map<u32, Line> = Map::new(&e);
    book.set(0, line(3, 0, 1_0000000, 0_3333333, 0_7500000));
    book.set(1, line(0, 3, 1_0000000, 0_9000000, 0_9000000));
    let h = health_of(&book);
    // 3 units at price 1.0 -> 3 base; weighted down 3 * 0.3333333 floors to 0.
    assert_eq!(h.collateral_base, 0);
    // 3 / 0.9 = 3.33 rounds up to 4.
    assert_eq!(h.liability_base, 4);
}
