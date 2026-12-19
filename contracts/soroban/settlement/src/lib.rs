// SPDX-License-Identifier: MIT

//! Perihelion settlement contract (Stellar-only).
//!
//! A user locks a Soroban token into this contract with `lock`, naming the
//! asset and minimum amount they want back and the account that should receive
//! it. A solver then calls `fill`, which in one atomic transaction pays the
//! recipient in the destination token and receives the locked source tokens.
//! If nobody fills before the deadline, the user (or anyone, after expiry)
//! calls `cancel` to refund the locked tokens to the user.
//!
//! Authorization is Stellar-native: the user authorizes `lock` and early
//! `cancel` with `require_auth`, and the solver authorizes `fill`. No
//! off-chain signature scheme is involved.

#![no_std]

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, symbol_short, token, Address, Env,
};

/// Maximum time a lock may stay open, in seconds (7 days).
pub const MAX_LOCK_DURATION_SECS: u64 = 7 * 24 * 60 * 60;

/// Persistent-storage TTL policy, in ledgers (~5 s each).
const TTL_THRESHOLD: u32 = 17_280; // ~1 day
const TTL_EXTEND_TO: u32 = 518_400; // ~30 days

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    /// The contract is paused; `lock` and `fill` are rejected.
    Paused = 1,
    /// `source_amount`, `min_dest_amount` or a fill amount is not positive.
    InvalidAmount = 2,
    /// The deadline is not in the future or is further out than the maximum.
    InvalidDeadline = 3,
    /// The token is not on the allowlist.
    TokenNotAllowed = 4,
    /// No intent exists with this id.
    IntentNotFound = 5,
    /// The intent is no longer open (already filled or cancelled).
    NotOpen = 6,
    /// The intent deadline has passed, so it can no longer be filled.
    Expired = 7,
    /// The fill amount is below the user's stated minimum.
    BelowMinimum = 8,
    /// The contract has not been initialised.
    NotInitialized = 9,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Status {
    /// Funds are locked and the intent can still be filled or cancelled.
    Open,
    /// A solver filled the intent; the locked funds went to the solver.
    Filled,
    /// The user cancelled the intent; the locked funds went back to the user.
    Cancelled,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Intent {
    pub id: u64,
    pub user: Address,
    /// Token the user locked.
    pub source_token: Address,
    pub source_amount: i128,
    /// Token the user wants back.
    pub dest_token: Address,
    /// Account that receives `dest_token`.
    pub recipient: Address,
    /// Smallest fill the user accepts, in `dest_token` units.
    pub min_dest_amount: i128,
    /// Unix time (seconds) after which the intent can no longer be filled.
    pub deadline: u64,
    pub status: Status,
    /// Solver that filled the intent, once filled.
    pub solver: Option<Address>,
    /// Amount the solver paid to the recipient, once filled.
    pub dest_amount: i128,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Admin,
    Paused,
    AllowedToken(Address),
    NextId,
    Intent(u64),
}

#[contract]
pub struct Perihelion;

fn load_intent(env: &Env, id: u64) -> Result<Intent, Error> {
    env.storage()
        .persistent()
        .get(&DataKey::Intent(id))
        .ok_or(Error::IntentNotFound)
}

fn store_intent(env: &Env, intent: &Intent) {
    let key = DataKey::Intent(intent.id);
    env.storage().persistent().set(&key, intent);
    env.storage()
        .persistent()
        .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
}

fn require_admin(env: &Env) -> Result<(), Error> {
    let admin: Address = env
        .storage()
        .instance()
        .get(&DataKey::Admin)
        .ok_or(Error::NotInitialized)?;
    admin.require_auth();
    Ok(())
}

fn require_allowed(env: &Env, token: &Address) -> Result<(), Error> {
    if env
        .storage()
        .persistent()
        .get::<_, bool>(&DataKey::AllowedToken(token.clone()))
        .unwrap_or(false)
    {
        Ok(())
    } else {
        Err(Error::TokenNotAllowed)
    }
}

fn require_not_paused(env: &Env) -> Result<(), Error> {
    if env
        .storage()
        .instance()
        .get::<_, bool>(&DataKey::Paused)
        .unwrap_or(false)
    {
        Err(Error::Paused)
    } else {
        Ok(())
    }
}

#[contractimpl]
impl Perihelion {
    /// Set the admin, who can pause the contract and manage the token allowlist.
    pub fn __constructor(env: Env, admin: Address) {
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage().instance().set(&DataKey::Paused, &false);
        env.storage().instance().set(&DataKey::NextId, &0u64);
    }

    /// Pause or unpause `lock` and `fill`. `cancel` always works so users can
    /// always reclaim their funds.
    pub fn set_paused(env: Env, paused: bool) -> Result<(), Error> {
        require_admin(&env)?;
        env.storage().instance().set(&DataKey::Paused, &paused);
        Ok(())
    }

    /// Allow or disallow a token for both locking and filling.
    pub fn set_token_allowed(env: Env, token: Address, allowed: bool) -> Result<(), Error> {
        require_admin(&env)?;
        let key = DataKey::AllowedToken(token);
        env.storage().persistent().set(&key, &allowed);
        Ok(())
    }

    /// Lock `source_amount` of `source_token` from `user` and open an intent
    /// that wants at least `min_dest_amount` of `dest_token` delivered to
    /// `recipient` before `deadline`. Returns the intent id.
    #[allow(clippy::too_many_arguments)]
    pub fn lock(
        env: Env,
        user: Address,
        source_token: Address,
        source_amount: i128,
        dest_token: Address,
        recipient: Address,
        min_dest_amount: i128,
        deadline: u64,
    ) -> Result<u64, Error> {
        require_not_paused(&env)?;
        user.require_auth();
        require_allowed(&env, &source_token)?;
        require_allowed(&env, &dest_token)?;
        if source_amount <= 0 || min_dest_amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        let now = env.ledger().timestamp();
        if deadline <= now || deadline > now.saturating_add(MAX_LOCK_DURATION_SECS) {
            return Err(Error::InvalidDeadline);
        }

        token::Client::new(&env, &source_token).transfer(
            &user,
            &env.current_contract_address(),
            &source_amount,
        );

        let id: u64 = env.storage().instance().get(&DataKey::NextId).unwrap_or(0);
        env.storage().instance().set(&DataKey::NextId, &(id + 1));

        let intent = Intent {
            id,
            user: user.clone(),
            source_token: source_token.clone(),
            source_amount,
            dest_token,
            recipient,
            min_dest_amount,
            deadline,
            status: Status::Open,
            solver: None,
            dest_amount: 0,
        };
        store_intent(&env, &intent);

        env.events().publish(
            (symbol_short!("lock"), id),
            (user, source_token, source_amount),
        );
        Ok(id)
    }

    /// Fill an open intent: the solver pays `dest_amount` of the destination
    /// token to the recipient and receives the locked source tokens, in one
    /// atomic transaction.
    pub fn fill(env: Env, solver: Address, id: u64, dest_amount: i128) -> Result<(), Error> {
        require_not_paused(&env)?;
        solver.require_auth();
        if dest_amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        let mut intent = load_intent(&env, id)?;
        if intent.status != Status::Open {
            return Err(Error::NotOpen);
        }
        if env.ledger().timestamp() >= intent.deadline {
            return Err(Error::Expired);
        }
        if dest_amount < intent.min_dest_amount {
            return Err(Error::BelowMinimum);
        }

        let contract = env.current_contract_address();
        token::Client::new(&env, &intent.dest_token).transfer(
            &solver,
            &intent.recipient,
            &dest_amount,
        );
        token::Client::new(&env, &intent.source_token).transfer(
            &contract,
            &solver,
            &intent.source_amount,
        );

        intent.status = Status::Filled;
        intent.solver = Some(solver.clone());
        intent.dest_amount = dest_amount;
        store_intent(&env, &intent);

        env.events()
            .publish((symbol_short!("fill"), id), (solver, dest_amount));
        Ok(())
    }

    /// Cancel an open intent and refund the locked tokens to the user. Before
    /// the deadline only the user can cancel; after it, anyone can, and the
    /// refund still goes to the user.
    pub fn cancel(env: Env, id: u64) -> Result<(), Error> {
        let mut intent = load_intent(&env, id)?;
        if intent.status != Status::Open {
            return Err(Error::NotOpen);
        }
        if env.ledger().timestamp() < intent.deadline {
            intent.user.require_auth();
        }

        token::Client::new(&env, &intent.source_token).transfer(
            &env.current_contract_address(),
            &intent.user,
            &intent.source_amount,
        );

        intent.status = Status::Cancelled;
        let user = intent.user.clone();
        store_intent(&env, &intent);

        env.events().publish((symbol_short!("cancel"), id), user);
        Ok(())
    }

    /// Read an intent by id.
    pub fn get_intent(env: Env, id: u64) -> Result<Intent, Error> {
        load_intent(&env, id)
    }

    /// Whether the contract is paused.
    pub fn is_paused(env: Env) -> bool {
        env.storage()
            .instance()
            .get(&DataKey::Paused)
            .unwrap_or(false)
    }

    /// Whether a token is on the allowlist.
    pub fn is_token_allowed(env: Env, token: Address) -> bool {
        env.storage()
            .persistent()
            .get::<_, bool>(&DataKey::AllowedToken(token))
            .unwrap_or(false)
    }

    /// The admin address.
    pub fn admin(env: Env) -> Result<Address, Error> {
        env.storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(Error::NotInitialized)
    }
}

#[cfg(test)]
mod test;
