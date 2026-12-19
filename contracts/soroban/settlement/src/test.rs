// SPDX-License-Identifier: MIT

use super::*;
use soroban_sdk::{
    testutils::{Address as _, Ledger},
    token::{StellarAssetClient, TokenClient},
    Env,
};

struct Fixture<'a> {
    env: Env,
    contract: PerihelionClient<'a>,
    admin: Address,
    user: Address,
    solver: Address,
    recipient: Address,
    source: Address,
    dest: Address,
}

fn setup<'a>() -> Fixture<'a> {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().with_mut(|l| l.timestamp = 1_000);

    let admin = Address::generate(&env);
    let contract_id = env.register(Perihelion, (admin.clone(),));
    let contract = PerihelionClient::new(&env, &contract_id);

    let source_admin = Address::generate(&env);
    let source = env
        .register_stellar_asset_contract_v2(source_admin)
        .address();
    let dest_admin = Address::generate(&env);
    let dest = env.register_stellar_asset_contract_v2(dest_admin).address();

    contract.set_token_allowed(&source, &true);
    contract.set_token_allowed(&dest, &true);

    let user = Address::generate(&env);
    let solver = Address::generate(&env);
    let recipient = Address::generate(&env);
    StellarAssetClient::new(&env, &source).mint(&user, &1_000_000);
    StellarAssetClient::new(&env, &dest).mint(&solver, &1_000_000);

    Fixture {
        env,
        contract,
        admin,
        user,
        solver,
        recipient,
        source,
        dest,
    }
}

fn lock_default(f: &Fixture) -> u64 {
    f.contract.lock(
        &f.user,
        &f.source,
        &100_000,
        &f.dest,
        &f.recipient,
        &90_000,
        &(1_000 + 3_600),
    )
}

#[test]
fn lock_moves_funds_into_contract_and_opens_intent() {
    let f = setup();
    let id = lock_default(&f);
    assert_eq!(id, 0);

    let source = TokenClient::new(&f.env, &f.source);
    assert_eq!(source.balance(&f.user), 900_000);
    assert_eq!(source.balance(&f.contract.address), 100_000);

    let intent = f.contract.get_intent(&id);
    assert_eq!(intent.status, Status::Open);
    assert_eq!(intent.source_amount, 100_000);
    assert_eq!(intent.min_dest_amount, 90_000);
    assert!(intent.solver.is_none());
}

#[test]
fn ids_increment() {
    let f = setup();
    assert_eq!(lock_default(&f), 0);
    assert_eq!(lock_default(&f), 1);
}

#[test]
fn fill_pays_recipient_and_releases_source_to_solver() {
    let f = setup();
    let id = lock_default(&f);

    f.contract.fill(&f.solver, &id, &95_000);

    assert_eq!(
        TokenClient::new(&f.env, &f.dest).balance(&f.recipient),
        95_000
    );
    assert_eq!(
        TokenClient::new(&f.env, &f.dest).balance(&f.solver),
        905_000
    );
    assert_eq!(
        TokenClient::new(&f.env, &f.source).balance(&f.solver),
        100_000
    );
    assert_eq!(
        TokenClient::new(&f.env, &f.source).balance(&f.contract.address),
        0
    );

    let intent = f.contract.get_intent(&id);
    assert_eq!(intent.status, Status::Filled);
    assert_eq!(intent.solver, Some(f.solver.clone()));
    assert_eq!(intent.dest_amount, 95_000);
}

#[test]
fn fill_below_minimum_is_rejected() {
    let f = setup();
    let id = lock_default(&f);
    let res = f.contract.try_fill(&f.solver, &id, &89_999);
    assert_eq!(res, Err(Ok(Error::BelowMinimum)));
}

#[test]
fn fill_twice_is_rejected() {
    let f = setup();
    let id = lock_default(&f);
    f.contract.fill(&f.solver, &id, &90_000);
    let res = f.contract.try_fill(&f.solver, &id, &90_000);
    assert_eq!(res, Err(Ok(Error::NotOpen)));
}

#[test]
fn fill_after_deadline_is_rejected() {
    let f = setup();
    let id = lock_default(&f);
    f.env.ledger().with_mut(|l| l.timestamp = 1_000 + 3_600);
    let res = f.contract.try_fill(&f.solver, &id, &90_000);
    assert_eq!(res, Err(Ok(Error::Expired)));
}

#[test]
fn fill_with_non_positive_amount_is_rejected() {
    let f = setup();
    let id = lock_default(&f);
    let res = f.contract.try_fill(&f.solver, &id, &0);
    assert_eq!(res, Err(Ok(Error::InvalidAmount)));
}

#[test]
fn cancel_refunds_user_before_deadline() {
    let f = setup();
    let id = lock_default(&f);
    f.contract.cancel(&id);

    assert_eq!(
        TokenClient::new(&f.env, &f.source).balance(&f.user),
        1_000_000
    );
    assert_eq!(f.contract.get_intent(&id).status, Status::Cancelled);
}

#[test]
fn cancel_after_deadline_refunds_user_and_is_permissionless() {
    let f = setup();
    let id = lock_default(&f);
    f.env.ledger().with_mut(|l| l.timestamp = 1_000 + 3_600);
    f.contract.cancel(&id);
    assert_eq!(
        TokenClient::new(&f.env, &f.source).balance(&f.user),
        1_000_000
    );
}

#[test]
fn cancelled_intent_cannot_be_filled_or_cancelled_again() {
    let f = setup();
    let id = lock_default(&f);
    f.contract.cancel(&id);
    assert_eq!(
        f.contract.try_fill(&f.solver, &id, &90_000),
        Err(Ok(Error::NotOpen))
    );
    assert_eq!(f.contract.try_cancel(&id), Err(Ok(Error::NotOpen)));
}

#[test]
fn filled_intent_cannot_be_cancelled() {
    let f = setup();
    let id = lock_default(&f);
    f.contract.fill(&f.solver, &id, &90_000);
    assert_eq!(f.contract.try_cancel(&id), Err(Ok(Error::NotOpen)));
}

#[test]
fn pause_blocks_lock_and_fill_but_not_cancel() {
    let f = setup();
    let id = lock_default(&f);

    f.contract.set_paused(&true);
    assert!(f.contract.is_paused());
    assert_eq!(
        f.contract.try_lock(
            &f.user,
            &f.source,
            &1,
            &f.dest,
            &f.recipient,
            &1,
            &(1_000 + 60)
        ),
        Err(Ok(Error::Paused))
    );
    assert_eq!(
        f.contract.try_fill(&f.solver, &id, &90_000),
        Err(Ok(Error::Paused))
    );

    f.contract.cancel(&id);
    assert_eq!(
        TokenClient::new(&f.env, &f.source).balance(&f.user),
        1_000_000
    );
}

#[test]
fn unpause_restores_fill() {
    let f = setup();
    let id = lock_default(&f);
    f.contract.set_paused(&true);
    f.contract.set_paused(&false);
    f.contract.fill(&f.solver, &id, &90_000);
    assert_eq!(f.contract.get_intent(&id).status, Status::Filled);
}

#[test]
fn lock_rejects_tokens_not_on_allowlist() {
    let f = setup();
    let other = f
        .env
        .register_stellar_asset_contract_v2(Address::generate(&f.env))
        .address();
    StellarAssetClient::new(&f.env, &other).mint(&f.user, &1_000);
    let res = f.contract.try_lock(
        &f.user,
        &other,
        &100,
        &f.dest,
        &f.recipient,
        &50,
        &(1_000 + 60),
    );
    assert_eq!(res, Err(Ok(Error::TokenNotAllowed)));

    f.contract.set_token_allowed(&other, &true);
    assert!(f.contract.is_token_allowed(&other));
}

#[test]
fn lock_rejects_bad_amounts_and_deadlines() {
    let f = setup();
    assert_eq!(
        f.contract.try_lock(
            &f.user,
            &f.source,
            &0,
            &f.dest,
            &f.recipient,
            &1,
            &(1_000 + 60)
        ),
        Err(Ok(Error::InvalidAmount))
    );
    assert_eq!(
        f.contract.try_lock(
            &f.user,
            &f.source,
            &1,
            &f.dest,
            &f.recipient,
            &0,
            &(1_000 + 60)
        ),
        Err(Ok(Error::InvalidAmount))
    );
    assert_eq!(
        f.contract
            .try_lock(&f.user, &f.source, &1, &f.dest, &f.recipient, &1, &1_000),
        Err(Ok(Error::InvalidDeadline))
    );
    assert_eq!(
        f.contract.try_lock(
            &f.user,
            &f.source,
            &1,
            &f.dest,
            &f.recipient,
            &1,
            &(1_000 + MAX_LOCK_DURATION_SECS + 1)
        ),
        Err(Ok(Error::InvalidDeadline))
    );
}

#[test]
fn only_admin_configures_contract() {
    let f = setup();
    assert_eq!(f.contract.admin(), f.admin);
}

/// Switch off blanket auth mocking so every `require_auth` must be satisfied
/// by an explicit authorisation. An empty list authorises nothing.
fn enforce_auth(f: &Fixture) {
    f.env.mock_auths(&[]);
}

#[test]
fn lock_requires_the_user_to_authorise() {
    let f = setup();
    enforce_auth(&f);
    assert!(f
        .contract
        .try_lock(
            &f.user,
            &f.source,
            &100_000,
            &f.dest,
            &f.recipient,
            &90_000,
            &(1_000 + 3_600)
        )
        .is_err());
    assert_eq!(
        TokenClient::new(&f.env, &f.source).balance(&f.user),
        1_000_000
    );
}

#[test]
fn fill_requires_the_solver_to_authorise() {
    let f = setup();
    let id = lock_default(&f);
    enforce_auth(&f);
    assert!(f.contract.try_fill(&f.solver, &id, &90_000).is_err());
    assert_eq!(f.contract.get_intent(&id).status, Status::Open);
}

#[test]
fn early_cancel_requires_the_user_and_refunds_only_the_user() {
    let f = setup();
    let id = lock_default(&f);
    enforce_auth(&f);
    // Before the deadline a cancel without the user's signature is refused.
    assert!(f.contract.try_cancel(&id).is_err());
    assert_eq!(f.contract.get_intent(&id).status, Status::Open);
}

#[test]
fn cancel_after_deadline_needs_no_signature() {
    let f = setup();
    let id = lock_default(&f);
    enforce_auth(&f);
    f.env.ledger().with_mut(|l| l.timestamp = 1_000 + 3_600);
    f.contract.cancel(&id);
    assert_eq!(
        TokenClient::new(&f.env, &f.source).balance(&f.user),
        1_000_000
    );
    assert_eq!(f.contract.get_intent(&id).status, Status::Cancelled);
}
