// SPDX-License-Identifier: MIT

#![no_std]
//! # Perihelion Settlement Contract
//!
//! The Stellar-side endpoint of the Perihelion intent bridge. It:
//!
//! 1. registers locked intents relayed from the source chain (`lz_receive` or
//!    `lz_receive_bytes` of a FillInstruction),
//! 2. lets a solver deliver the destination asset from its own inventory and be
//!    repaid on the source chain (`fill_intent`), and
//! 3. lets anyone unwind an expired intent and refund the user
//!    (`cancel_expired_intent`).
//!
//! Safety rests on per-intent idempotency markers, an endpoint-only + peer-checked
//! message boundary, and Soroban transaction atomicity (a failed check rolls back
//! any token transfer in the same call). See `docs/TECHNICAL-ARCHITECTURE.md`.

mod asset;
pub mod constants;
mod endpoint;
mod error;
mod messages;
mod strkey;
mod types;

#[cfg(test)]
mod test;

#[cfg(test)]
mod fuzz;

#[cfg(test)]
mod event_shape_spec;

#[cfg(test)]
mod ttl_archival;

pub use constants::*;

/// Solver-reputation EWMA smoothing: `ewma = (ewma * (DENOM - NUM) + sample * NUM) / DENOM`.
/// `NUM / DENOM` is the weight of the newest latency sample (1/10 here).
/// Local to the contract (not a cross-chain protocol constant), so kept out of
/// the generated `constants.rs`.
const REPUTATION_EWMA_WEIGHT_NUM: u64 = 1;
const REPUTATION_EWMA_WEIGHT_DENOM: u64 = 10;

pub use endpoint::{EndpointClient, LzEndpoint};
pub use error::PerihelionError;
pub use types::*;

use soroban_sdk::{contract, contractimpl, panic_with_error, token, Address, Bytes, BytesN, Env};

use messages::{encode_cancel_intent, encode_fill_confirmed};

// =============================================================================
// EVENT CONSTANTS (issue #341)
// =============================================================================
// Every event topic is the event's full snake_case name, exactly as listed in
// the event-shape specification below (issue #679). Names of 9 characters or
// fewer are compile-time constants built with symbol_short!; longer names
// cannot use symbol_short! and are built at emission time by the helper
// functions, which wrap Symbol::new. No topic is abbreviated.

mod events {
    use soroban_sdk::{symbol_short, Env, Symbol};

    pub const PEER_SET: Symbol = symbol_short!("peer_set");
    pub const FILLED: Symbol = symbol_short!("filled");
    pub const CANCELLED: Symbol = symbol_short!("cancelled");

    macro_rules! long_topics {
        ($($name:ident),* $(,)?) => {
            $(
                pub fn $name(env: &Env) -> Symbol {
                    Symbol::new(env, stringify!($name))
                }
            )*
        };
    }

    long_topics!(
        initialized,
        endpoint_set,
        endpoint_change_proposed,
        endpoint_change_cancelled,
        peer_change_proposed,
        peer_change_cancelled,
        peer_change_expired,
        endpoint_change_expired,
        admin_transfer_started,
        admin_transfer_completed,
        admin_transfer_cancelled,
        guardian_set,
        paused_set,
        paused_eid_set,
        native_token_set,
        keeper_reward_set,
        keeper_reward_paid,
        keeper_reward_skipped,
        dispatch_keeper_reward_set,
        dest_token_allowed_set,
        max_intent_amount_set,
        max_ttl_set,
        rolling_window_cap_set,
        rolling_window_cap_triggered,
        rolling_window_cap_reset,
        registered,
        confirmation_sent,
        cancelled_inbound,
        cancelled_before_registration,
        cancel_ignored,
        nonce_words_pruned,
        value_cap_rejected,
        fill_instruction_rejected,
        enforced_options_set,
    );
}

// =============================================================================
// EVENT SHAPE SPECIFICATION (issue #102)
// =============================================================================
//
// Events are the off-chain integration surface for indexers, relayers, and
// monitoring tooling. Each event shape below is a VERSIONED INTERFACE that must
// be asserted by tests. Changes to event topics or payloads MUST be reflected
// in both the constants above AND the corresponding EVM-side events.
//
// EVM equivalence: See `contracts/evm/src/PerihelionEscrow.sol` for matching
// event definitions. Cross-chain wire vectors in `contracts/shared/wire-vectors/`.
//
// Event shapes (topics tuple, data tuple). The Symbol column is the exact
// topic placed on the wire — subscribe to it verbatim.
//
// | Symbol                         | Topics                                 | Data
// |--------------------------------|----------------------------------------|------
// | `initialized`                  | ("initialized",)                       | (admin: Address, endpoint: Address, native_token: Address)
// | `endpoint_set`                 | ("endpoint_set",)                      | (old: Option<Address>, new: Address)
// | `endpoint_change_proposed`     | ("endpoint_change_proposed",)          | (old: Option<Address>, new: Address, ready_at: u64)
// | `endpoint_change_cancelled`    | ("endpoint_change_cancelled",)         | ()
// | `peer_set`                     | ("peer_set",)                          | (eid: u32, old: Option<BytesN<32>>, new: BytesN<32>)
// | `peer_change_proposed`         | ("peer_change_proposed",)              | (eid: u32, old: Option<BytesN<32>>, new: BytesN<32>, ready_at: u64)
// | `peer_change_cancelled`        | ("peer_change_cancelled",)             | (eid: u32)
// | `peer_change_expired`          | ("peer_change_expired",)               | (eid: u32)
// | `endpoint_change_expired`      | ("endpoint_change_expired",)           | ()
// | `admin_transfer_started`       | ("admin_transfer_started",)            | (old: Address, new: Address)
// | `admin_transfer_completed`     | ("admin_transfer_completed",)          | (old: Address, new: Address)
// | `admin_transfer_cancelled`     | ("admin_transfer_cancelled",)          | ()
// | `guardian_set`                 | ("guardian_set",)                      | (old: Option<Address>, new: Address)
// | `paused_set`                   | ("paused_set",)                        | (paused: bool)
// | `paused_eid_set`               | ("paused_eid_set",)                    | (eid: u32, paused: bool)
// | `native_token_set`             | ("native_token_set",)                  | (native_token: Address)
// | `keeper_reward_set`            | ("keeper_reward_set",)                 | (reward: i128)
// | `keeper_reward_paid`           | ("keeper_reward_paid", intent_hash)    | (caller: Address, reward: i128)
// | `keeper_reward_skipped`        | ("keeper_reward_skipped", intent_hash) | (caller: Address, reward: i128)
// | `dispatch_keeper_reward_set`   | ("dispatch_keeper_reward_set",)        | (reward: i128)
// | `dest_token_allowed_set`       | ("dest_token_allowed_set",)            | (token: Address, allowed: bool)
// | `max_intent_amount_set`        | ("max_intent_amount_set",)             | (token: Address, max_amount: i128)
// | `max_ttl_set`                  | ("max_ttl_set",)                       | (old: u32, new: u32)
// | `rolling_window_cap_set`       | ("rolling_window_cap_set",)            | (token: Address, duration: u64, cap: i128)
// | `rolling_window_cap_triggered` | ("rolling_window_cap_triggered",)      | (window_start: u64, accumulated: i128)
// | `rolling_window_cap_reset`     | ("rolling_window_cap_reset",)          | (token: Address)
// | `registered`                   | ("registered", intent_hash)            | (src_eid: u32, deadline: u64)
// | `filled`                       | ("filled", intent_hash)                | (solver: Address, dest_asset: Address, fill_amount: i128, src_eid: u32)
// | `confirmation_sent`            | ("confirmation_sent", intent_hash)     | (solver: Address)
// | `cancelled`                    | ("cancelled", intent_hash)             | (src_eid: u32, deadline: u64)
// | `cancelled_inbound`            | ("cancelled_inbound", intent_hash)     | (src_eid: u32)
// | `cancelled_before_registration`| ("cancelled_before_registration", intent_hash) | (src_eid: u32)
// | `cancel_ignored`               | ("cancel_ignored", intent_hash)        | (status: u32)
// | `nonce_words_pruned`           | ("nonce_words_pruned",)                | (eid: u32, old_floor: u64, new_floor: u64)
// | `value_cap_rejected`           | ("value_cap_rejected", intent_hash)    | (src_eid: u32, amount: i128)
// | `fill_instruction_rejected`    | ("fill_instruction_rejected", intent_hash) | (src_eid: u32, code: u32)
// | `enforced_options_set`         | ("enforced_options_set",)              | (eid: u32, options: Bytes)

/// Default TTL ceiling for extensions (issue #340). Mirrors the representative
/// network `max_entry_ttl`; operator must set_max_ttl if network value differs.
/// 3110400 ledgers at ~5 s/ledger = ~180 days.
pub const MAX_TTL_DEFAULT: u32 = 3_110_400;
// Re-export for backwards compatibility and convenience.
pub const MAX_TTL: u32 = MAX_TTL_DEFAULT;

/// Lower bound accepted by `set_max_ttl` (issue #719). The contract extends its
/// longest-lived entries — the `Settled`/`Cancelled` idempotency markers,
/// `ConfirmationSent` records and nonce-bitmap words — to `MAX_TTL`, so a clamp
/// below that target would let them expire before the protocol's replay-safety
/// argument assumes. Values under this bound are rejected rather than stored.
pub const MIN_MAX_TTL: u32 = MAX_TTL_DEFAULT;

/// Upper bound accepted by `set_max_ttl` (issue #719). A clamp above the
/// network's real `max_entry_ttl` is silently ineffective, so values above the
/// protocol ceiling for `max_entry_ttl` (~1 year at ~5 s/ledger) are rejected
/// instead of being stored as an apparently valid but inert configuration.
pub const MAX_TTL_CEILING: u32 = 6_312_000;

/// Instance-entry TTL policy (issue #912). The instance holds the admin, endpoint,
/// peers, pause flags, caps and nonce floors, so when its remaining TTL drops below
/// `INSTANCE_TTL_THRESHOLD` ledgers it is extended to `INSTANCE_TTL_EXTEND`
/// (~70 days at ~5 s/ledger). Every state-changing entrypoint bumps it.
pub const INSTANCE_TTL_THRESHOLD: u32 = 17_280;
pub const INSTANCE_TTL_EXTEND: u32 = 1_209_600;

/// Cap on how many fully-consumed `InboundNonceWord` entries
/// `prune_nonce_words` may delete in one call (issue #718). 256 words × 64
/// nonces = up to 16,384 nonces reclaimed per invocation, bounding the scan
/// so the entrypoint stays within Soroban CPU/instruction limits regardless
/// of how far the floor has fallen behind. Repeat calls advance further.
pub const MAX_PRUNE_WORDS_PER_CALL: u32 = 256;

/// Maximum number of intent hashes accepted by `list_undispatched_intents` in
/// a single call (issue #1075). Each hash costs two persistent `has` lookups,
/// so an unbounded input would exhaust the simulation instruction budget and
/// fail with an opaque error. Callers batch their backlog in chunks of at most
/// this many hashes; larger inputs are rejected with `BatchTooLarge`.
pub const MAX_LIST_BATCH: u32 = 100;
/// Extra TTL margin (~7 days at ~5s/ledger) beyond an intent's deadline, to
/// absorb late confirmations and the refund window.
const GRACE_LEDGERS: u32 = 120_960;
/// Minimum ledger close time, in seconds, used to convert a unix deadline into
/// a TTL bump target. Using the *minimum* close time (4 s) means
/// `secs / MIN_SECS_PER_LEDGER` always over-estimates the ledger count, so the
/// TTL is over-provisioned relative to the actual close rate. This is the safe
/// direction: a too-generous TTL wastes a small amount of rent but an
/// under-estimate can allow the entry to be archived while still live.
/// Safety invariant: always round TTL *up*, never down.
const MIN_SECS_PER_LEDGER: u64 = 4;

/// Latest Stellar timestamp at which `dispatch_confirmation` may still dispatch a
/// FillConfirmed for an intent with `deadline` (issue #1067). This is
/// `deadline + MIN_DISPATCH_WINDOW - CROSS_CHAIN_LATENCY_BUDGET`, i.e. the EVM
/// refund boundary minus the cross-chain latency budget, so the message has a
/// positive margin to land before `cancelExpired` opens on EVM.
pub const fn dispatch_cutoff(deadline: u64) -> u64 {
    deadline
        .saturating_add(MIN_DISPATCH_WINDOW)
        .saturating_sub(CROSS_CHAIN_LATENCY_BUDGET)
}
/// Default executor `lzReceive` gas limit encoded into outbound Type-3 options
/// (issue #1065). Sized for the EVM escrow's `_onFillConfirmed` / `_onCancelIntent`
/// handlers, which include an ERC-20 transfer plus bookkeeping. 200_000 leaves a
/// comfortable margin over the measured gas; admins can override per destination
/// eid with `set_enforced_options`.
pub const DEFAULT_LZ_RECEIVE_GAS: u128 = 200_000;

/// Ledgers a fill must stay unconfirmed before a third party may collect the
/// dispatch keeper reward. About 30 minutes at ~5 second ledger close, matching
/// `MIN_DISPATCH_WINDOW`. Without this delay the reward subsidises every fill
/// instead of compensating a stalled confirmation.
pub const DISPATCH_REWARD_GRACE_LEDGERS: u32 = 360;

/// Minimum delay for peer changes (issue #165). Brings Soroban peer-management
/// under comparable delay/governance as the EVM side (PerihelionTimelock.MIN_DELAY).
/// Matches the EVM's 1-day minimum to give users time to react to peer rotations.
pub const MIN_PEER_CHANGE_DELAY: u64 = 86_400; // 1 day in seconds

/// Grace period for confirming a peer change after the minimum delay elapses.
/// Proposals older than this window are rejected as stale (issue #292).
/// Mirrors EVM's GRACE_PERIOD to prevent indefinite confirmation windows.
pub const PEER_CHANGE_GRACE: u64 = 1_209_600; // 14 days in seconds

/// Maximum delay for peer changes. Prevents governance from bricking peer
/// rotation with an unworkably long delay. Mirrors EVM's MAX_DELAY.
pub const MAX_PEER_CHANGE_DELAY: u64 = 2_592_000; // 30 days in seconds

/// How long a guardian-initiated pause lasts before it auto-expires (issue
/// #1072). Mirrors the EVM escrow's guardian pause TTL: the guardian can halt
/// the contract instantly for incident response, but the pause lapses on its
/// own so a compromised guardian cannot brick the contract indefinitely.
pub const GUARDIAN_PAUSE_TTL: u64 = 86_400; // 1 day in seconds

/// Minimum time between guardian-initiated pauses (issue #1072). Mirrors the
/// EVM escrow's guardian cooldown so a compromised guardian cannot keep the
/// contract permanently paused by re-pausing as each TTL lapses.
pub const GUARDIAN_PAUSE_COOLDOWN: u64 = 3_600; // 1 hour in seconds

#[contract]
pub struct Perihelion;

#[contractimpl]
impl Perihelion {
    /// Configure the contract with an admin, the trusted LayerZero endpoint, and the
    /// native token address. Runs as the Soroban constructor, so the configuration is
    /// written in the same transaction that creates the contract instance (issue #910).
    /// There is no separate initialiser to front-run: the first observable state of
    /// the contract already names its admin and endpoint.
    ///
    /// # Validation (issue #18)
    /// - `admin` and `endpoint` must be distinct addresses. Conflating them
    ///   collapses the authorization model: the endpoint is the trusted transport
    ///   layer (sole caller of `lz_receive`), while admin is the governance key
    ///   (rotates config, pauses/unpauses). These roles must remain separate.
    ///   The EVM escrow rejects a zero endpoint address; we extend that principle
    ///   by also rejecting role collisions, since misconfiguration at init is
    ///   unrecoverable (there is no re-init path).
    ///
    /// # Expected address kinds
    /// - `endpoint`: must be a **contract** address — the LayerZero endpoint
    ///   contract deployed on Stellar that calls `lz_receive`.
    /// - `admin`: typically an **account** (keypair) or a multisig/timelock
    ///   contract. Should never be the same address as `endpoint`.
    /// - `native_token`: the SAC (Stellar Asset Contract) address for the native
    ///   token on the current network. Differs by network (Testnet, Futurenet, Pubnet).
    ///   Used to pay keeper rewards. Issue #173.
    ///
    /// Emits an `initialized` event so deployment tooling can confirm the
    /// configured values without polling storage.
    pub fn __constructor(env: Env, admin: Address, endpoint: Address, native_token: Address) {
        let storage = env.storage().instance();
        // Issue #18: reject identical admin and endpoint — role separation invariant.
        // A constructor cannot return an error to the deployer, so a failed check
        // aborts the deployment transaction, which is the only atomic outcome here.
        if admin == endpoint {
            panic_with_error!(&env, PerihelionError::AdminEndpointCollision);
        }
        storage.set(&DataKey::Admin, &admin);
        storage.set(&DataKey::Endpoint, &endpoint);
        storage.set(&DataKey::NativeToken, &native_token);
        storage.set(&DataKey::Paused, &false);
        // Issue #173: initialize keeper reward to 0. Admin must call set_keeper_reward
        // to enable keeper incentives for cancel_expired_intent.
        storage.set(&DataKey::KeeperReward, &0i128);
        // Initialize dispatch keeper reward to 0. Admin must call set_dispatch_keeper_reward
        // to enable keeper incentives for dispatch_confirmation.
        storage.set(&DataKey::DispatchKeeperReward, &0i128);
        Self::bump_instance(&env);

        // Issue #16/#18: emit an event so deployment tooling and off-chain
        // monitors can confirm the configured roles without polling storage.
        env.events().publish(
            (events::initialized(&env),),
            (admin, endpoint, native_token),
        );
    }

    // --- Admin configuration ---------------------------------------------------

    /// Propose a new trusted endpoint, subject to the same delayed two-step
    /// flow as `propose_peer` (issue #500, #1069, #1070). Admin-only.
    ///
    /// This is the **sole** rotation path for the trusted endpoint: the former
    /// instant `set_endpoint` entrypoint has been removed (issue #1069), so no
    /// entrypoint can change `DataKey::Endpoint` without the delay. The endpoint
    /// is the stronger of the two authorities (`lz_receive` trusts it
    /// unconditionally before the peer check even runs), so it gets the same
    /// one-day public delay / `PEER_CHANGE_GRACE` confirmation window as peers.
    ///
    /// Mirrors `propose_peer` (issue #1070):
    /// - rejects with `PendingEndpointChangeExists` when a proposal is already
    ///   pending, so a compromised admin cannot silently replace a benign
    ///   pending proposal and restart its timer,
    /// - validates `new_endpoint != admin` at proposal time
    ///   (`AdminEndpointCollision`), enforcing role separation on every write
    ///   path (issue #18),
    /// - accepts a bounded `delay` in `[MIN_PEER_CHANGE_DELAY, MAX_PEER_CHANGE_DELAY]`
    ///   and stores it with the proposal.
    ///
    /// Emits `endpoint_change_proposed(old, new, ready_at)`.
    ///
    /// # Errors
    /// - `InvalidDelay` if delay < MIN_PEER_CHANGE_DELAY or delay > MAX_PEER_CHANGE_DELAY
    /// - `PendingEndpointChangeExists` if an endpoint change is already pending
    /// - `AdminEndpointCollision` if `new_endpoint` equals the current admin
    pub fn propose_endpoint(
        env: Env,
        new_endpoint: Address,
        delay: u64,
    ) -> Result<(), PerihelionError> {
        Self::bump_instance(&env);
        let admin = Self::require_admin(&env)?;
        admin.require_auth();
        if !(MIN_PEER_CHANGE_DELAY..=MAX_PEER_CHANGE_DELAY).contains(&delay) {
            return Err(PerihelionError::InvalidDelay);
        }

        if env.storage().instance().has(&DataKey::PendingEndpoint) {
            return Err(PerihelionError::PendingEndpointChangeExists);
        }

        // Issue #18/#1069: role separation must hold on every write path.
        if admin == new_endpoint {
            return Err(PerihelionError::AdminEndpointCollision);
        }

        let old: Option<Address> = env.storage().instance().get(&DataKey::Endpoint);
        let now = env.ledger().timestamp();
        let ready_at = now + delay;

        // Issue #1071: an expired pending proposal is treated as absent. Clear
        // it (and emit the expiry event) so a new proposal succeeds without a
        // manual cancel once the grace window has lapsed.
        if let Some(proposed_at) = env
            .storage()
            .instance()
            .get::<DataKey, u64>(&DataKey::PendingEndpointTime)
        {
            if now > proposed_at + MIN_PEER_CHANGE_DELAY + PEER_CHANGE_GRACE {
                env.storage().instance().remove(&DataKey::PendingEndpoint);
                env.storage()
                    .instance()
                    .remove(&DataKey::PendingEndpointTime);
                env.events()
                    .publish((events::endpoint_change_expired(&env),), ());
            }
        }

        env.storage()
            .instance()
            .set(&DataKey::PendingEndpoint, &new_endpoint);
        env.storage()
            .instance()
            .set(&DataKey::PendingEndpointTime, &now);
        env.storage()
            .instance()
            .set(&DataKey::PendingEndpointDelay, &delay);
        env.events().publish(
            (events::endpoint_change_proposed(&env),),
            (old, new_endpoint, ready_at),
        );
        Ok(())
    }

    /// Confirm and apply a pending endpoint change (issue #500, #1070). Admin-only.
    /// Must be called after the delay stored with the proposal has elapsed since
    /// `propose_endpoint` and within `PEER_CHANGE_GRACE` of that delay elapsing,
    /// mirroring `confirm_peer`.
    ///
    /// Emits `endpoint_set(old, new)` on success.
    ///
    /// # Errors
    /// - `NotPendingEndpointChange` if no endpoint change is pending
    /// - `EndpointChangeNotReady` if the stored delay has not yet elapsed
    /// - `EndpointChangeExpired` if the grace period has elapsed since the proposal
    /// - `AdminEndpointCollision` if the proposed endpoint equals the current admin
    pub fn confirm_endpoint(env: Env) -> Result<(), PerihelionError> {
        Self::bump_instance(&env);
        Self::require_admin(&env)?.require_auth();

        let proposed_endpoint: Address = env
            .storage()
            .instance()
            .get(&DataKey::PendingEndpoint)
            .ok_or(PerihelionError::NotPendingEndpointChange)?;

        let proposed_at: u64 = env
            .storage()
            .instance()
            .get(&DataKey::PendingEndpointTime)
            .ok_or(PerihelionError::NotPendingEndpointChange)?;

        let delay: u64 = env
            .storage()
            .instance()
            .get(&DataKey::PendingEndpointDelay)
            .ok_or(PerihelionError::NotPendingEndpointChange)?;

        let now = env.ledger().timestamp();
        if now < proposed_at + delay {
            return Err(PerihelionError::EndpointChangeNotReady);
        }

        if now > proposed_at + delay + PEER_CHANGE_GRACE {
            // Issue #1071: perform the cleanup and return Ok so the storage
            // writes and the expiry event are not rolled back by an Err return.
            env.storage().instance().remove(&DataKey::PendingEndpoint);
            env.storage()
                .instance()
                .remove(&DataKey::PendingEndpointTime);
            env.storage()
                .instance()
                .remove(&DataKey::PendingEndpointDelay);
            env.events()
                .publish((events::endpoint_change_expired(&env),), ());
            return Ok(());
        }

        let admin = Self::require_admin(&env)?;
        if admin == proposed_endpoint {
            return Err(PerihelionError::AdminEndpointCollision);
        }

        let old: Option<Address> = env.storage().instance().get(&DataKey::Endpoint);
        env.storage()
            .instance()
            .set(&DataKey::Endpoint, &proposed_endpoint);
        env.storage().instance().remove(&DataKey::PendingEndpoint);
        env.storage()
            .instance()
            .remove(&DataKey::PendingEndpointTime);
        env.storage()
            .instance()
            .remove(&DataKey::PendingEndpointDelay);

        env.events()
            .publish((events::endpoint_set(&env),), (old, proposed_endpoint));
        Ok(())
    }

    /// Cancel a pending endpoint change (issue #500). Admin-only. Mirrors
    /// `cancel_pending_peer`.
    ///
    /// Emits `endpoint_change_cancelled()`.
    pub fn cancel_pending_endpoint(env: Env) -> Result<(), PerihelionError> {
        Self::bump_instance(&env);
        Self::require_admin(&env)?.require_auth();

        env.storage().instance().remove(&DataKey::PendingEndpoint);
        env.storage()
            .instance()
            .remove(&DataKey::PendingEndpointTime);
        env.storage()
            .instance()
            .remove(&DataKey::PendingEndpointDelay);

        env.events()
            .publish((events::endpoint_change_cancelled(&env),), ());
        Ok(())
    }

    /// Retrieve a pending endpoint change, if one exists (issue #500, #1070).
    /// Returns (proposed_endpoint, proposed_at_timestamp, ready_at, expires_at)
    /// or None if no change is pending. Mirrors `get_pending_peer`.
    pub fn get_pending_endpoint(
        env: Env,
    ) -> Result<Option<(Address, u64, u64, u64)>, PerihelionError> {
        let endpoint: Option<Address> = env.storage().instance().get(&DataKey::PendingEndpoint);
        let time: Option<u64> = env.storage().instance().get(&DataKey::PendingEndpointTime);
        let delay: Option<u64> = env.storage().instance().get(&DataKey::PendingEndpointDelay);

        Ok(match (endpoint, time, delay) {
            (Some(e), Some(t), Some(d)) => {
                let ready_at = t.saturating_add(d);
                let expires_at = t.saturating_add(d).saturating_add(PEER_CHANGE_GRACE);
                Some((e, t, ready_at, expires_at))
            }
            _ => None,
        })
    }

    /// Propose a new peer (EVM escrow address) for a source endpoint id (issue #165).
    /// Admin-only. Initiates a delayed peer change; the change becomes effective
    /// only after the specified delay has elapsed and the admin calls `confirm_peer`.
    ///
    /// The `delay` parameter must be between `MIN_PEER_CHANGE_DELAY` and
    /// `MAX_PEER_CHANGE_DELAY`. This brings Soroban peer-management under the same
    /// governance/delay model as the EVM side (PerihelionTimelock), preventing instant
    /// unauthorized peer rotation if the admin key is compromised.
    ///
    /// Emits `peer_change_proposed(eid, old_peer, new_peer, ready_at)` (issue #165).
    ///
    /// # Errors
    /// - `InvalidDelay` if delay < MIN_PEER_CHANGE_DELAY or delay > MAX_PEER_CHANGE_DELAY
    ///
    /// # Peer symmetry (issue #15)
    /// The same peer address is used for **both** inbound validation
    /// (`lz_receive` checks `origin.sender == Peer(origin.src_eid)`) and
    /// outbound dispatch (`dispatch` looks up `Peer(dst_eid)` where
    /// `dst_eid == rec.src_eid`). This is the intended design: the trusted
    /// counterparty for a given endpoint id is symmetric.
    pub fn propose_peer(
        env: Env,
        eid: u32,
        new_peer: BytesN<32>,
        delay: u64,
    ) -> Result<(), PerihelionError> {
        Self::bump_instance(&env);
        Self::require_admin(&env)?.require_auth();

        // Issue #1115: bootstrap path. The first peer for an eid may be set with
        // `delay = 0` so a fresh corridor can go live in one ledger. Every
        // rotation (Peer(eid) already set) still requires the full delay.
        let is_bootstrap = !env.storage().instance().has(&DataKey::Peer(eid))
            && !env.storage().instance().has(&DataKey::PeerEverSet(eid));
        let min_delay = if is_bootstrap {
            0
        } else {
            MIN_PEER_CHANGE_DELAY
        };
        if !(min_delay..=MAX_PEER_CHANGE_DELAY).contains(&delay) {
            return Err(PerihelionError::InvalidDelay);
        }

        let now = env.ledger().timestamp();

        // Issue #1071: an expired pending proposal is treated as absent. Clear
        // it (and emit the expiry event) so a new proposal succeeds without a
        // manual cancel once the grace window has lapsed.
        if let (Some(proposed_at), Some(pending_delay)) = (
            env.storage()
                .instance()
                .get::<DataKey, u64>(&DataKey::PendingPeerTime(eid)),
            env.storage()
                .instance()
                .get::<DataKey, u64>(&DataKey::PendingPeerDelay(eid)),
        ) {
            if now > proposed_at + pending_delay + PEER_CHANGE_GRACE {
                env.storage().instance().remove(&DataKey::PendingPeer(eid));
                env.storage()
                    .instance()
                    .remove(&DataKey::PendingPeerTime(eid));
                env.storage()
                    .instance()
                    .remove(&DataKey::PendingPeerDelay(eid));
                env.events()
                    .publish((events::peer_change_expired(&env),), (eid,));
            }
        }

        if env.storage().instance().has(&DataKey::PendingPeer(eid)) {
            return Err(PerihelionError::PendingPeerChangeExists);
        }

        let old_peer: Option<BytesN<32>> = env.storage().instance().get(&DataKey::Peer(eid));
        let ready_at = now + delay;

        env.storage()
            .instance()
            .set(&DataKey::PendingPeer(eid), &new_peer);
        env.storage()
            .instance()
            .set(&DataKey::PendingPeerTime(eid), &now);
        env.storage()
            .instance()
            .set(&DataKey::PendingPeerDelay(eid), &delay);
        env.events().publish(
            (events::peer_change_proposed(&env),),
            (eid, old_peer, new_peer, ready_at),
        );
        Ok(())
    }

    /// Confirm and apply a pending peer change (issue #165). Admin-only.
    /// Must be called after the specified delay has elapsed since `propose_peer`
    /// was called and within the grace period (`PEER_CHANGE_GRACE`).
    /// Atomically sets the new peer address and clears the pending state.
    ///
    /// Emits `peer_set(eid, old, new)` when the change is applied (issue #16).
    /// Emits `peer_change_expired(eid)` when rejecting a stale proposal (issue #292).
    ///
    /// # Errors
    /// - `NotPendingPeerChange` if no peer change is pending for this eid
    /// - `PeerChangeNotReady` if the specified delay has not yet elapsed
    /// - `PeerChangeExpired` if the grace period has elapsed since the proposal
    pub fn confirm_peer(env: Env, eid: u32) -> Result<(), PerihelionError> {
        Self::bump_instance(&env);
        Self::require_admin(&env)?.require_auth();

        let proposed_peer: BytesN<32> = env
            .storage()
            .instance()
            .get(&DataKey::PendingPeer(eid))
            .ok_or(PerihelionError::NotPendingPeerChange)?;

        let proposed_at: u64 = env
            .storage()
            .instance()
            .get(&DataKey::PendingPeerTime(eid))
            .ok_or(PerihelionError::NotPendingPeerChange)?;

        let delay: u64 = env
            .storage()
            .instance()
            .get(&DataKey::PendingPeerDelay(eid))
            .ok_or(PerihelionError::NotPendingPeerChange)?;

        let now = env.ledger().timestamp();
        if now < proposed_at + delay {
            return Err(PerihelionError::PeerChangeNotReady);
        }

        if now > proposed_at + delay + PEER_CHANGE_GRACE {
            // Issue #1071: perform the cleanup and return Ok so the storage
            // writes and the expiry event are not rolled back by an Err return.
            env.events()
                .publish((events::peer_change_expired(&env),), (eid,));
            env.storage().instance().remove(&DataKey::PendingPeer(eid));
            env.storage()
                .instance()
                .remove(&DataKey::PendingPeerTime(eid));
            env.storage()
                .instance()
                .remove(&DataKey::PendingPeerDelay(eid));
            return Ok(());
        }

        let old_peer: Option<BytesN<32>> = env.storage().instance().get(&DataKey::Peer(eid));
        env.storage()
            .instance()
            .set(&DataKey::Peer(eid), &proposed_peer);
        // Issue #1115: remember that this eid has had a peer so the bootstrap
        // path (delay = 0) is never available again for it.
        env.storage()
            .instance()
            .set(&DataKey::PeerEverSet(eid), &true);
        env.storage().instance().remove(&DataKey::PendingPeer(eid));
        env.storage()
            .instance()
            .remove(&DataKey::PendingPeerTime(eid));
        env.storage()
            .instance()
            .remove(&DataKey::PendingPeerDelay(eid));

        env.events()
            .publish((events::PEER_SET,), (eid, old_peer, proposed_peer));
        Ok(())
    }

    /// Cancel a pending peer change (issue #165). Admin-only.
    /// Clears any pending peer change without applying it, allowing the admin
    /// to revoke a proposed change before the delay expires.
    ///
    /// Emits `peer_change_cancelled(eid)` (issue #165).
    pub fn cancel_pending_peer(env: Env, eid: u32) -> Result<(), PerihelionError> {
        Self::bump_instance(&env);
        Self::require_admin(&env)?.require_auth();

        env.storage().instance().remove(&DataKey::PendingPeer(eid));
        env.storage()
            .instance()
            .remove(&DataKey::PendingPeerTime(eid));
        env.storage()
            .instance()
            .remove(&DataKey::PendingPeerDelay(eid));

        env.events()
            .publish((events::peer_change_cancelled(&env),), (eid,));
        Ok(())
    }

    /// Retrieve the currently-active peer address for an endpoint id.
    pub fn get_peer(env: Env, eid: u32) -> Result<Option<BytesN<32>>, PerihelionError> {
        Ok(env.storage().instance().get(&DataKey::Peer(eid)))
    }

    /// Retrieve a pending peer change, if one exists (issue #165).
    /// Returns (proposed_peer, proposed_at_timestamp, ready_at, expires_at) or None if no change pending.
    /// Allows callers to observe the confirmation window without manual computation (issue #292).
    pub fn get_pending_peer(
        env: Env,
        eid: u32,
    ) -> Result<Option<(BytesN<32>, u64, u64, u64)>, PerihelionError> {
        let peer: Option<BytesN<32>> = env.storage().instance().get(&DataKey::PendingPeer(eid));
        let time: Option<u64> = env.storage().instance().get(&DataKey::PendingPeerTime(eid));
        let delay: Option<u64> = env
            .storage()
            .instance()
            .get(&DataKey::PendingPeerDelay(eid));

        Ok(match (peer, time, delay) {
            (Some(p), Some(t), Some(d)) => {
                let ready_at = t.saturating_add(d);
                let expires_at = t.saturating_add(d).saturating_add(PEER_CHANGE_GRACE);
                Some((p, t, ready_at, expires_at))
            }
            _ => None,
        })
    }

    /// Begin a two-step admin handover (issue #17).
    ///
    /// Stores `new_admin` as `PendingAdmin`. The nominee must call
    /// `accept_admin` (authorizing as themselves) to complete the transfer.
    /// This mirrors the EVM `transferOwnership` / `acceptOwnership` pattern and
    /// prevents a fat-fingered or uncontrolled address from permanently capturing
    /// governance.
    ///
    /// To cancel a pending handover, call `cancel_admin_transfer` (issue #1073).
    ///
    /// Emits `admin_transfer_started(old, new)` (issue #16).
    ///
    /// # Errors
    /// - `AdminUnchanged` if `new_admin` equals the current admin
    pub fn set_admin(env: Env, new_admin: Address) -> Result<(), PerihelionError> {
        Self::bump_instance(&env);
        let current = Self::require_admin(&env)?;
        current.require_auth();
        if new_admin == current {
            return Err(PerihelionError::AdminUnchanged);
        }
        // Issue #1114: role separation must hold on the admin side too. An
        // endpoint that also becomes admin collapses two trust domains into one.
        if let Some(endpoint) = env
            .storage()
            .instance()
            .get::<DataKey, Address>(&DataKey::Endpoint)
        {
            if new_admin == endpoint {
                return Err(PerihelionError::AdminEndpointCollision);
            }
        }
        env.storage()
            .instance()
            .set(&DataKey::PendingAdmin, &new_admin);
        env.events().publish(
            (events::admin_transfer_started(&env),),
            (current, new_admin),
        );
        Ok(())
    }

    /// Cancel a pending admin handover (issue #1073). Admin-only.
    ///
    /// Clears `PendingAdmin` without completing the transfer, so a mistaken
    /// nomination can be revoked with a distinct event that monitoring can
    /// tell apart from a new transfer.
    ///
    /// Emits `admin_transfer_cancelled()`.
    ///
    /// # Errors
    /// - `NotPendingAdminTransfer` if no admin transfer is pending
    pub fn cancel_admin_transfer(env: Env) -> Result<(), PerihelionError> {
        Self::bump_instance(&env);
        Self::require_admin(&env)?.require_auth();
        if !env.storage().instance().has(&DataKey::PendingAdmin) {
            return Err(PerihelionError::NotPendingAdminTransfer);
        }
        env.storage().instance().remove(&DataKey::PendingAdmin);
        env.events()
            .publish((events::admin_transfer_cancelled(&env),), ());
        Ok(())
    }

    /// Complete a pending admin handover (issue #17).
    ///
    /// Must be called by the address stored in `PendingAdmin`. Atomically
    /// promotes the nominee to `Admin` and clears `PendingAdmin`.
    ///
    /// Emits `admin_transfer_completed(old, new)` (issue #16).
    pub fn accept_admin(env: Env) -> Result<(), PerihelionError> {
        let pending: Address = env
            .storage()
            .instance()
            .get(&DataKey::PendingAdmin)
            .ok_or(PerihelionError::NotPendingAdmin)?;
        pending.require_auth();
        let old = Self::require_admin(&env)?;
        // Issue #1114: re-check role separation at acceptance time. The endpoint
        // may have been rotated between `set_admin` and `accept_admin`, so the
        // check in `set_admin` alone is not sufficient.
        if let Some(endpoint) = env
            .storage()
            .instance()
            .get::<DataKey, Address>(&DataKey::Endpoint)
        {
            if pending == endpoint {
                return Err(PerihelionError::AdminEndpointCollision);
            }
        }
        env.storage().instance().set(&DataKey::Admin, &pending);
        env.storage().instance().remove(&DataKey::PendingAdmin);
        Self::bump_instance(&env);
        env.events()
            .publish((events::admin_transfer_completed(&env),), (old, pending));
        Ok(())
    }

    /// Emergency halt of state-mutating entrypoints. Admin-only. Fail-safe: a
    /// paused contract cannot move funds.
    ///
    /// Emits `paused_set(value)` (issue #16).
    pub fn set_paused(env: Env, paused: bool) -> Result<(), PerihelionError> {
        Self::bump_instance(&env);
        Self::require_admin(&env)?.require_auth();
        env.storage().instance().set(&DataKey::Paused, &paused);
        // An admin unpause clears any guardian pause expiry (issue #1072).
        env.storage()
            .instance()
            .remove(&DataKey::GuardianPauseExpiry);
        env.events().publish((events::paused_set(&env),), (paused,));
        Ok(())
    }

    /// Set the guardian address (issue #1072). Admin-only.
    ///
    /// The guardian is a hot key that can pause the contract instantly for
    /// incident response, mirroring the EVM escrow's guardian. It cannot
    /// unpause or change any configuration; those remain admin-only.
    ///
    /// Emits `guardian_set(old, new)`.
    pub fn set_guardian(env: Env, new_guardian: Address) -> Result<(), PerihelionError> {
        Self::bump_instance(&env);
        Self::require_admin(&env)?.require_auth();
        let old: Option<Address> = env.storage().instance().get(&DataKey::Guardian);
        env.storage()
            .instance()
            .set(&DataKey::Guardian, &new_guardian);
        env.events()
            .publish((events::guardian_set(&env),), (old, new_guardian));
        Ok(())
    }

    /// Pause the contract as the guardian (issue #1072). Guardian-only.
    ///
    /// The pause auto-expires after `GUARDIAN_PAUSE_TTL` seconds, and a new
    /// guardian pause cannot be issued until `GUARDIAN_PAUSE_COOLDOWN` seconds
    /// have elapsed since the previous one. This mirrors the EVM escrow's
    /// guardian semantics: instant incident response without letting a
    /// compromised guardian brick the contract indefinitely.
    ///
    /// Emits `paused_set(true)`.
    ///
    /// # Errors
    /// - `NotInitialized` if no guardian is configured
    /// - `GuardianCooldownActive` if the cooldown has not elapsed
    pub fn pause(env: Env) -> Result<(), PerihelionError> {
        Self::bump_instance(&env);
        let guardian: Address = env
            .storage()
            .instance()
            .get(&DataKey::Guardian)
            .ok_or(PerihelionError::NotInitialized)?;
        guardian.require_auth();

        let now = env.ledger().timestamp();
        if let Some(last) = env
            .storage()
            .instance()
            .get::<DataKey, u64>(&DataKey::GuardianLastPauseAt)
        {
            if now < last.saturating_add(GUARDIAN_PAUSE_COOLDOWN) {
                return Err(PerihelionError::GuardianCooldownActive);
            }
        }

        env.storage().instance().set(&DataKey::Paused, &true);
        env.storage().instance().set(
            &DataKey::GuardianPauseExpiry,
            &now.saturating_add(GUARDIAN_PAUSE_TTL),
        );
        env.storage()
            .instance()
            .set(&DataKey::GuardianLastPauseAt, &now);
        env.events().publish((events::paused_set(&env),), (true,));
        Ok(())
    }

    /// Pause or unpause a specific corridor (endpoint id). Admin-only.
    /// When paused, all inbound FillInstructions on that corridor are rejected,
    /// effectively quarantining a single compromised chain without halting others
    /// (issue #25, issue #287).
    ///
    /// Exit paths (dispatch_confirmation, cancel_expired_intent, on_cancel_inbound)
    /// remain available even when a corridor is paused, to prevent fund stranding.
    ///
    /// Emits `paused_eid_set(eid, paused)` event.
    pub fn set_paused_eid(env: Env, eid: u32, paused: bool) -> Result<(), PerihelionError> {
        Self::bump_instance(&env);
        Self::require_admin(&env)?.require_auth();
        // Issue #1074: per-eid pause flags live in persistent storage so the
        // instance entry stays fixed-size. Setting false removes the key
        // instead of writing `false`.
        let key = DataKey::PausedEid(eid);
        if paused {
            let ps = env.storage().persistent();
            ps.set(&key, &true);
            ps.extend_ttl(&key, Self::max_ttl(&env) / 2, Self::max_ttl(&env));
        } else {
            env.storage().persistent().remove(&key);
        }
        env.events()
            .publish((events::paused_eid_set(&env),), (eid, paused));
        Ok(())
    }

    /// Set the keeper reward paid to callers of `cancel_expired_intent`. Admin-only.
    /// A non-zero reward incentivizes third parties to refund expired intents,
    /// improving the liveness of the cancellation path (issue #173).
    ///
    /// The reward is paid in stroops (Stellar's smallest unit, 1 XLM = 10_000_000 stroops).
    /// Set to 0 to disable the keeper reward and require self-service refunds.
    ///
    /// # Safety
    /// Increasing the reward decreases contract reserves. Operators should ensure
    /// sufficient funds are available to cover the payout (or accept refund failures
    /// if reserves are depleted). A typical pattern is to prepay a reserve account
    /// and use the `set_keeper_reward` to control the payout rate.
    ///
    /// Emits `keeper_reward_set(new_reward)` event.
    pub fn set_keeper_reward(env: Env, reward: i128) -> Result<(), PerihelionError> {
        Self::bump_instance(&env);
        Self::require_admin(&env)?.require_auth();
        if reward < 0 {
            return Err(PerihelionError::InvalidAmount);
        }
        env.storage()
            .instance()
            .set(&DataKey::KeeperReward, &reward);
        env.events()
            .publish((events::keeper_reward_set(&env),), (reward,));
        Ok(())
    }

    /// Set the keeper reward for `dispatch_confirmation`. Admin-only.
    ///
    /// When non-zero, any caller of `dispatch_confirmation` (the permissionless
    /// third-party dispatch path) receives this amount of stroops from the
    /// contract's native-token balance after the FillConfirmed message is
    /// dispatched. This incentivises keepers to push stalled confirmations
    /// through so the source-chain escrow is notified and the solver's capital
    /// is recovered, without requiring the solver itself to remain funded after
    /// it has already paid out on Stellar.
    ///
    /// Independent of `KeeperReward` (which covers `cancel_expired_intent`) so
    /// each incentive can be tuned to the cost of the corresponding LayerZero
    /// message. Setting to 0 disables the incentive (default). Paid from the
    /// same contract native-token reserve funded by admin pre-deposit.
    ///
    /// Emits `dispatch_keeper_reward_set(new_reward)` event.
    pub fn set_dispatch_keeper_reward(env: Env, reward: i128) -> Result<(), PerihelionError> {
        Self::bump_instance(&env);
        Self::require_admin(&env)?.require_auth();
        if reward < 0 {
            return Err(PerihelionError::InvalidAmount);
        }
        env.storage()
            .instance()
            .set(&DataKey::DispatchKeeperReward, &reward);
        env.events()
            .publish((events::dispatch_keeper_reward_set(&env),), (reward,));
        Ok(())
    }

    /// Allow or disallow a contract-native (SEP-41) token as a `C...`
    /// `destAsset`. Admin-only.
    ///
    /// A `C...` identifier is settled by calling `transfer` on that contract
    /// directly, so only tokens the operator has vetted may be named. Inbound
    /// FillInstructions naming a token that is not allowed are rejected with
    /// `UnsupportedDestAsset` (the LayerZero message stays retryable, so it can
    /// be redelivered once the token is allowed). `native` and `CODE:ISSUER`
    /// identifiers need no entry: they resolve to the native token and to the
    /// asset's derived Stellar Asset Contract respectively.
    ///
    /// Set the enforced LayerZero executor options for outbound messages to
    /// `eid` (issue #1065). Admin-only.
    ///
    /// LayerZero V2 requires a Type-3 options blob carrying an executor
    /// `lzReceive` gas limit; an empty blob leaves the destination executor with
    /// no gas budget, so `_onFillConfirmed` / `_onCancelIntent` on the EVM
    /// escrow would fail. When no override is stored, `dispatch` and
    /// `quote_lz_fee` encode a default blob with `DEFAULT_LZ_RECEIVE_GAS`.
    ///
    /// Emits `enforced_options_set(eid, options)` event.
    pub fn set_enforced_options(env: Env, eid: u32, options: Bytes) -> Result<(), PerihelionError> {
        Self::bump_instance(&env);
        Self::require_admin(&env)?.require_auth();
        env.storage()
            .instance()
            .set(&DataKey::EnforcedOptions(eid), &options);
        env.events()
            .publish((events::enforced_options_set(&env),), (eid, options));
        Ok(())
    }

    /// The enforced executor options used for outbound messages to `eid`
    /// (issue #1065): the admin override if set, otherwise the default Type-3
    /// blob encoding `DEFAULT_LZ_RECEIVE_GAS`.
    pub fn get_enforced_options(env: Env, eid: u32) -> Bytes {
        Self::enforced_options(&env, eid)
    }

    /// Emits `dest_token_allowed_set(token, allowed)` event.
    pub fn set_dest_token_allowed(
        env: Env,
        token: Address,
        allowed: bool,
    ) -> Result<(), PerihelionError> {
        Self::bump_instance(&env);
        Self::require_admin(&env)?.require_auth();
        // Issue #1074: the allowlist lives in persistent storage so the
        // instance entry stays fixed-size and invocation cost does not grow
        // with the number of allowlisted tokens.
        let key = DataKey::AllowedDestToken(token.clone());
        if allowed {
            let ps = env.storage().persistent();
            ps.set(&key, &true);
            ps.extend_ttl(&key, Self::max_ttl(&env) / 2, Self::max_ttl(&env));
        } else {
            env.storage().persistent().remove(&key);
        }
        env.events()
            .publish((events::dest_token_allowed_set(&env),), (token, allowed));
        Ok(())
    }

    /// Whether `token` is allowlisted as a contract-native `destAsset`.
    pub fn is_dest_token_allowed(env: Env, token: Address) -> bool {
        env.storage()
            .persistent()
            .has(&DataKey::AllowedDestToken(token))
    }

    /// Resolve a canonical `destAsset` identifier to the token contract a fill
    /// would transfer: `native` → the native token, `CODE:ISSUER` → its Stellar
    /// Asset Contract, `C...` → that contract if allowlisted. Lets solvers and
    /// integrators check an intent's asset before locking funds.
    pub fn resolve_dest_asset(env: Env, asset_id: Bytes) -> Result<Address, PerihelionError> {
        Self::resolve_dest_asset_id(&env, &asset_id)
    }

    /// Set the per-intent maximum amount (value cap). Admin-only.
    /// Rejects any intent with min_dest_amount > max_amount. Set to 0 to disable.
    /// Issue #286: This cap is applied to the destination asset amount on Stellar
    /// (denominated in 7 decimals for Stellar assets).
    ///
    /// Emits `max_intent_amount_set(max_amount)` event.
    /// Set the per-asset maximum for a single intent. Admin-only.
    /// If max_amount is 0, intents for this asset have no per-intent cap (unlimited).
    /// Issue #145: Per-asset caps ensure high-value assets don't constrain low-value ones.
    ///
    /// # Parameters
    /// - `token`: the destination asset address to configure
    /// - `max_amount`: maximum amount a single intent can register (0 = unlimited)
    ///
    /// Emits `max_intent_amount_set(token, max_amount)` event.
    pub fn set_max_intent_amount(
        env: Env,
        token: Address,
        max_amount: i128,
    ) -> Result<(), PerihelionError> {
        Self::bump_instance(&env);
        Self::require_admin(&env)?.require_auth();
        if max_amount < 0 {
            return Err(PerihelionError::InvalidAmount);
        }
        env.storage()
            .instance()
            .set(&DataKey::MaxIntentAmount(token.clone()), &max_amount);
        env.events()
            .publish((events::max_intent_amount_set(&env),), (token, max_amount));
        Ok(())
    }

    /// Set the rolling-window value cap per asset. Admin-only.
    /// Aggregates min_dest_amount across all intents for a specific asset
    /// registered within each duration window. If the cumulative amount exceeds cap,
    /// the rolling-window breach is triggered for that asset.
    /// Issue #286/#929: This cap is applied per-asset on the destination chain.
    ///
    /// # Parameters
    /// - `token`: the destination asset address to configure
    /// - `duration`: rolling window size in seconds (0 to disable)
    /// - `cap`: maximum aggregate amount per window (0 to disable)
    ///
    /// A non-zero `cap` with `duration == 0` is rejected with `InvalidDuration`
    /// (issue #1118): `enforce_value_caps` skips the rolling check entirely when
    /// the duration is zero, so storing such a pair would silently disable the
    /// cap while the event suggested it was active. This matches the EVM
    /// setter, which rejects the same configuration with `InvalidDuration`.
    /// `cap == 0` is accepted with any duration (the cap is disabled).
    ///
    /// Emits `rolling_window_cap_set(token, duration, cap)` event.
    ///
    /// # Errors
    /// - `InvalidAmount` if `cap < 0`
    /// - `InvalidDuration` if `cap > 0 && duration == 0`
    pub fn set_rolling_window_cap(
        env: Env,
        token: Address,
        duration: u64,
        cap: i128,
    ) -> Result<(), PerihelionError> {
        Self::bump_instance(&env);
        Self::require_admin(&env)?.require_auth();
        if cap < 0 {
            return Err(PerihelionError::InvalidAmount);
        }
        // Issue #1118: a positive cap with a zero window would be silently
        // ignored by `enforce_value_caps`, so reject it like the EVM setter.
        if cap > 0 && duration == 0 {
            return Err(PerihelionError::InvalidDuration);
        }
        env.storage()
            .instance()
            .set(&DataKey::RollingWindowDuration(token.clone()), &duration);
        env.storage()
            .instance()
            .set(&DataKey::RollingWindowCap(token.clone()), &cap);
        env.events().publish(
            (events::rolling_window_cap_set(&env),),
            (token, duration, cap),
        );
        Ok(())
    }

    /// Reset the triggered rolling-window cap for a specific asset to allow new intents. Admin-only.
    /// Must be called at or after RollingWindowResetEarliestAt for the asset to unblock registration.
    /// Issue #286/#711/#929: Clears the breached window's bucket and re-anchors the window start per asset.
    ///
    /// # Parameters
    /// - `token`: the destination asset address whose cap should be reset
    ///
    /// Emits `rolling_window_cap_reset(token)` event.
    pub fn reset_rolling_window_cap(env: Env, token: Address) -> Result<(), PerihelionError> {
        Self::bump_instance(&env);
        Self::require_admin(&env)?.require_auth();

        let now = env.ledger().timestamp();
        if let Some(reset_at) = env
            .storage()
            .instance()
            .get::<DataKey, u64>(&DataKey::RollingWindowResetEarliestAt(token.clone()))
        {
            if now < reset_at {
                return Err(PerihelionError::DeadlineNotPassed);
            }
        }

        let storage = env.storage().instance();

        // Clear the breached window's bucket (issue #711).
        if let Some(window_start) =
            storage.get::<DataKey, u64>(&DataKey::LatestWindowStart(token.clone()))
        {
            storage.remove(&DataKey::RollingWindowBucket(token.clone(), window_start));
        }

        // Re-anchor the window start to the current reset time so a fresh window begins.
        let duration = storage
            .get::<DataKey, u64>(&DataKey::RollingWindowDuration(token.clone()))
            .unwrap_or(0);
        if duration > 0 {
            let new_window_start = (now / duration) * duration;
            storage.set(
                &DataKey::LatestWindowStart(token.clone()),
                &new_window_start,
            );
        }

        storage.set(&DataKey::RollingWindowTriggered(token.clone()), &false);
        storage.remove(&DataKey::RollingWindowResetEarliestAt(token.clone()));
        env.events()
            .publish((events::rolling_window_cap_reset(&env),), (token,));
        Ok(())
    }

    /// Set the native token (SAC) address. Admin-only. Required for keeper reward
    /// payouts. The address differs per network (Testnet, Futurenet, Pubnet).
    /// Issue #173.
    pub fn set_native_token(env: Env, native_token: Address) -> Result<(), PerihelionError> {
        Self::bump_instance(&env);
        Self::require_admin(&env)?.require_auth();
        env.storage()
            .instance()
            .set(&DataKey::NativeToken, &native_token);
        env.events()
            .publish((events::native_token_set(&env),), (native_token,));
        Ok(())
    }

    /// Get the native token address. Returns None if not yet configured.
    pub fn native_token(env: Env) -> Option<Address> {
        env.storage().instance().get(&DataKey::NativeToken)
    }

    /// Set the maximum TTL for storage entry extensions (issue #340). Admin-only.
    /// Must be called if the network's max_entry_ttl differs from MAX_TTL_DEFAULT.
    /// All TTL extensions are clamped to this value; setting it too low can cause
    /// archival failures if the network value is higher.
    ///
    /// The accepted range is `[MIN_MAX_TTL, MAX_TTL_CEILING]` (issue #719).
    /// Values below the contract's own `MAX_TTL` extension target would let its
    /// longest-lived markers expire early, and values above the protocol's
    /// `max_entry_ttl` ceiling are silently ineffective, so both are rejected
    /// instead of stored (which also rejects 0). Typical value: 3110400 for
    /// mainnet/testnet.
    ///
    /// Emits `max_ttl_set(old, new)` so off-chain monitors can alert on a change
    /// to this replay-safety-relevant clamp without polling storage (issue #719).
    pub fn set_max_ttl(env: Env, max_ttl: u32) -> Result<(), PerihelionError> {
        Self::bump_instance(&env);
        Self::require_admin(&env)?.require_auth();
        if !(MIN_MAX_TTL..=MAX_TTL_CEILING).contains(&max_ttl) {
            return Err(PerihelionError::InvalidAmount);
        }
        let old: u32 = env
            .storage()
            .instance()
            .get(&DataKey::MaxTtl)
            .unwrap_or(MAX_TTL_DEFAULT);
        env.storage().instance().set(&DataKey::MaxTtl, &max_ttl);
        env.events()
            .publish((events::max_ttl_set(&env),), (old, max_ttl));
        Ok(())
    }

    /// Get the configured maximum TTL, or the default if not set.
    pub fn get_max_ttl(env: Env) -> u32 {
        env.storage()
            .instance()
            .get(&DataKey::MaxTtl)
            .unwrap_or(MAX_TTL_DEFAULT)
    }

    /// Reclaim the rent of fully-consumed inbound-nonce bitmap words (issue
    /// #718). Permissionless: anyone may pay to shrink the contract's storage
    /// footprint, so no keeper is on the critical path.
    ///
    /// Scans `DataKey::InboundNonceWord(eid, w)` for `w` in
    /// `[floor_word .. floor_word + MAX_PRUNE_WORDS_PER_CALL)` where
    /// `floor_word = get_inbound_nonce_floor(eid) / 64`. A word is deleted
    /// only when all 64 of its bits are set — i.e. every nonce it covers has
    /// been consumed — and it lies strictly below the next not-yet-consumed
    /// word, so no in-flight (unconsumed) nonce is ever straddled by the
    /// advance. (Word 0 is complete when bits 1..=63 are set: nonce 0 is
    /// invalid and rejected before any bitmap lookup.) The floor is then
    /// raised to the first word that is missing or not fully consumed; every
    /// nonce below it is rejected by the floor check in `accept_nonce`, so
    /// deleting the words beneath it cannot re-open a replay.
    ///
    /// Work per call is capped by `MAX_PRUNE_WORDS_PER_CALL` (256 words = up
    /// to 16,384 nonces) to bound CPU and keep the invocation inside Soroban
    /// resource limits; repeat calls advance further.
    ///
    /// Emits `nonce_words_pruned(eid, old_floor, new_floor)` (issue #718).
    /// No-op (and no event) when nothing below the floor can be reclaimed.
    pub fn prune_nonce_words(env: Env, eid: u32) -> Result<(), PerihelionError> {
        Self::bump_instance(&env);
        // Deliberately NOT gated on the pause flag (issue #1076). Pruning only
        // deletes bitmap words that are fully consumed and strictly below the
        // replay floor, and moves no funds: the floor check in `accept_nonce`
        // rejects every nonce those words covered, so deleting them cannot
        // re-open a replay. Keeping this permissionless during a pause lets
        // keepers reclaim storage rent on dead words during long incidents,
        // when rent otherwise keeps accruing on entries nothing can use.

        let instance = env.storage().instance();
        let floor: u64 = instance.get(&DataKey::InboundNonceFloor(eid)).unwrap_or(0);
        let old_floor = floor;

        // Word containing the current floor. Words strictly below it were
        // already pruned by earlier calls.
        let mut word = floor / 64;

        // Scan forward over contiguous fully-consumed words.
        let ps = env.storage().persistent();
        let mut scanned: u32 = 0;
        while scanned < MAX_PRUNE_WORDS_PER_CALL {
            // Word 0 special case: nonce 0 is invalid (LayerZero nonces start
            // at 1) and is rejected by `accept_nonce` before any bitmap
            // lookup, so bit 0 of word 0 can never be set. Word 0 is complete
            // when its other 63 bits are.
            let complete_mask: u64 = if word == 0 { u64::MAX - 1 } else { u64::MAX };
            let word_key = DataKey::InboundNonceWord(eid, word);
            let w: u64 = match ps.get(&word_key) {
                Some(w) => w,
                // Missing word: either never used or already pruned. In either
                // case nothing more can be reclaimed contiguously — stop.
                None => break,
            };
            if w != complete_mask {
                // Not every nonce this word covers has been consumed; the
                // window may still deliver stragglers. Stop before it.
                break;
            }
            // Fully consumed and strictly below the not-yet-consumed frontier:
            // delete it and move the floor past it.
            ps.remove(&word_key);
            word += 1;
            scanned += 1;
        }

        // Floor moves to the first nonce of the first word that did NOT get
        // pruned (or stays put if none were). Note: when the scan stopped on a
        // partially-consumed word W, the new floor is W's first nonce, i.e.
        // every nonce of W remains > floor and keeps its bitmap lookup.
        let new_floor = word * 64;
        if new_floor > old_floor {
            instance.set(&DataKey::InboundNonceFloor(eid), &new_floor);
            env.events().publish(
                (events::nonce_words_pruned(&env),),
                (eid, old_floor, new_floor),
            );
        }
        Ok(())
    }

    /// Get the per-eid inbound-nonce low-water mark (issue #718): every nonce
    /// below this value has been consumed and rejected by the floor check in
    /// `accept_nonce`; its bitmap word, if any, has been pruned.
    pub fn get_inbound_nonce_floor(env: Env, eid: u32) -> u64 {
        env.storage()
            .instance()
            .get(&DataKey::InboundNonceFloor(eid))
            .unwrap_or(0)
    }

    // --- LayerZero inbound -----------------------------------------------------

    /// LayerZero receive hook for the raw wire bytes of a `FillInstruction` or
    /// `CancelIntent` payload (#722).
    ///
    /// The endpoint — or the adapter contract that stands in for it — calls this
    /// with the unmodified `message` field from the LayerZero packet. The call is
    /// authenticated against the configured endpoint and the registered peer
    /// **before** any bytes are parsed, then the payload is decoded by the same
    /// `messages::decode_message` the differential-fuzz harness fuzzes, and
    /// finally dispatched through the identical pause gate, nonce guard and
    /// handlers as the typed entrypoint.
    ///
    /// This puts the fuzzed decoder on a callable production path: it now parses
    /// attacker-controlled inbound bytes rather than existing only as a
    /// specification artefact. Malformed payloads are rejected with
    /// `MalformedPayload`; `UntrustedPeer` and `StaleNonce` behave exactly as they
    /// do on the typed path.
    pub fn lz_receive_bytes(
        env: Env,
        origin: Origin,
        _guid: BytesN<32>,
        message: Bytes,
    ) -> Result<(), PerihelionError> {
        Self::bump_instance(&env);
        Self::authorize_inbound(&env, &origin)?;

        let (msg_type, fill_instruction, cancel_instruction) =
            messages::decode_message(&env, &message)?;
        let parsed = if msg_type == MSG_FILL_INSTRUCTION {
            // A release build accepts only canonical EVM-originated bytes. The
            // solver word binds this registration to the exact source-chain
            // locking key; zero is reserved for typed test fixtures only.
            if fill_instruction.locked_solver.is_none() {
                return Err(PerihelionError::MalformedPayload);
            }
            let intent_hash = fill_instruction.intent_hash.clone();
            let dest_asset = match Self::resolve_dest_asset_id(&env, &fill_instruction.dest_asset) {
                Ok(a) => a,
                Err(e) if Self::is_deterministic_policy_rejection(e) => {
                    // A disallowed dest asset cannot become fillable by retrying
                    // this packet. Consume the nonce and tombstone the intent so
                    // a CancelIntent can be dispatched (issue #1063).
                    Self::reject_fill_instruction(&env, &origin, &intent_hash, e)?;
                    return Ok(());
                }
                Err(e) => return Err(e),
            };
            LzMessage::FillInstruction(fill_instruction.into_fill_instruction(dest_asset))
        } else {
            // `decode_message` only ever returns MSG_FILL_INSTRUCTION or
            // MSG_CANCEL_INTENT; any other discriminant is already
            // MalformedPayload by the time we get here.
            LzMessage::Cancel(cancel_instruction.ok_or(PerihelionError::MalformedPayload)?)
        };

        Self::apply_inbound(&env, &origin, parsed)
    }

    // --- Solver fill -----------------------------------------------------------

    /// Validate fill inputs and stage the intent record for filling (issue #338).
    /// Returns the data key and the mutated record ready for commitment.
    /// This is the canonical validation point shared by both fill entrypoints.
    fn validate_and_stage_fill(
        env: &Env,
        solver: &Address,
        solver_evm: &BytesN<32>,
        intent_hash: &BytesN<32>,
        fill_amount: i128,
    ) -> Result<(DataKey, IntentRecord), PerihelionError> {
        // The EVM escrow decodes solver_evm as a 20-byte address left-padded to
        // 32 bytes and reverts on anything else. That revert happens after the
        // destination transfer has settled here, so the fill could not be
        // recovered. Reject the malformed shape before any token moves.
        let raw = solver_evm.to_array();
        if raw[..12].iter().any(|b| *b != 0) || raw[12..].iter().all(|b| *b == 0) {
            return Err(PerihelionError::InvalidSolverEvm);
        }

        // Terminal-state guard via cheap markers (survives record archival).
        if Self::is_finalized(env, intent_hash) {
            return Err(PerihelionError::IntentFinalized);
        }

        let key = DataKey::Intent(intent_hash.clone());
        let rec: IntentRecord = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(PerihelionError::IntentNotFound)?;

        if rec.status != IntentStatus::Locked {
            return Err(PerihelionError::AlreadyFilled);
        }
        let now = env.ledger().timestamp();
        if now.saturating_add(MIN_DISPATCH_WINDOW) > rec.deadline {
            return Err(PerihelionError::IntentExpired);
        }
        if let Some(ref pref) = rec.preferred_solver {
            if pref != solver && now < rec.reservation_expires {
                return Err(PerihelionError::ReservedForSolver);
            }
        }
        // The source escrow identity is authoritative during the reservation
        // window. Once it expires, another solver may fill and receive the
        // confirmation payout before the source refund grace period closes.
        if let Some(ref locked_solver) = rec.solver_evm {
            if locked_solver != solver_evm && now < rec.reservation_expires {
                return Err(PerihelionError::ReservedForSolver);
            }
        }
        if fill_amount <= 0 {
            return Err(PerihelionError::InvalidAmount);
        }
        if fill_amount < rec.min_dest_amount {
            return Err(PerihelionError::InsufficientFillAmount);
        }

        Ok((key, rec))
    }

    /// Solver delivers `dest_asset` to the intent recipient from its own inventory,
    /// records the fill, and durably marks the intent `Filled`. Does NOT dispatch the
    /// cross-chain FillConfirmed message; call `dispatch_confirmation` separately.
    /// This separation makes the messaging leg independently retriable (Issue #12).
    ///
    /// # WARNING — loss scenario (issue #1078)
    /// This is a two-transaction path. The destination transfer to the user
    /// happens here, but the solver is only repaid on the source chain once
    /// `dispatch_confirmation` lands. If that second call does not execute
    /// before `deadline + MIN_DISPATCH_WINDOW`, `dispatch_confirmation` reverts
    /// with `IntentExpired` forever, the EVM escrow refunds the user through
    /// `cancelExpired`, and the solver absorbs the full fill amount. Prefer the
    /// atomic `fill_intent`. To make this path safe by construction, this
    /// entrypoint refuses to run unless
    /// `now + MIN_DISPATCH_WINDOW + SAFETY_MARGIN <= deadline`, guaranteeing a
    /// window in which the confirmation can still be dispatched.
    pub fn deliver_intent(
        env: Env,
        solver: Address,
        solver_evm: BytesN<32>,
        intent_hash: BytesN<32>,
        fill_amount: i128,
    ) -> Result<(), PerihelionError> {
        solver.require_auth();
        Self::require_not_paused(&env)?;

        let (key, mut rec) =
            Self::validate_and_stage_fill(&env, &solver, &solver_evm, &intent_hash, fill_amount)?;

        // Issue #1078: refuse to deliver into a window too short for the
        // follow-up dispatch_confirmation to land before the source escrow's
        // refund boundary. Without this guard the solver could pay the user
        // here and then be unable to ever dispatch the confirmation, losing
        // its principal to a double payout.
        if env
            .ledger()
            .timestamp()
            .saturating_add(MIN_DISPATCH_WINDOW)
            .saturating_add(SAFETY_MARGIN)
            > rec.deadline
        {
            return Err(PerihelionError::IntentExpired);
        }

        // Effects before interactions: flip status, write the settled marker.
        rec.status = IntentStatus::Filled;
        rec.solver = Some(solver.clone());
        rec.solver_evm = Some(solver_evm.clone());
        rec.fill_amount = fill_amount;
        rec.fill_ledger = env.ledger().sequence();
        env.storage().persistent().set(&key, &rec);
        env.storage()
            .persistent()
            .set(&DataKey::Settled(intent_hash.clone()), &true);

        // Interaction: deliver the destination asset from the solver to the user.
        token::TokenClient::new(&env, &rec.dest_asset).transfer(
            &solver,
            &rec.recipient,
            &fill_amount,
        );

        // Refresh TTLs touched by this call.
        let bump = Self::ttl_for_deadline(&env, rec.deadline);
        env.storage().persistent().extend_ttl(&key, bump / 2, bump);
        env.storage().persistent().extend_ttl(
            &DataKey::Settled(intent_hash.clone()),
            Self::max_ttl(&env) / 2,
            Self::max_ttl(&env),
        );
        Self::bump_instance(&env);

        env.events().publish(
            (events::FILLED, intent_hash),
            (solver, rec.dest_asset, fill_amount, rec.src_eid),
        );
        Ok(())
    }

    /// Dispatch the FillConfirmed message for an already-filled intent.
    /// Permissionless: any party can pay to push a stuck confirmation through.
    /// Guarded against double-dispatch by a marker. Advances intent to `ConfirmationSent`.
    /// Returns error if the intent is not in `Filled` status or confirmation already sent.
    ///
    /// Note: This is an exit path — it completes a payment for value already delivered
    /// on Stellar. A pause halting this path would strand solver funds with no recovery,
    /// so it remains available even during a global pause (issue #288).
    pub fn dispatch_confirmation(
        env: Env,
        caller: Address,
        intent_hash: BytesN<32>,
        lz_fee: i128,
    ) -> Result<(), PerihelionError> {
        Self::bump_instance(&env);
        caller.require_auth();

        // Guard against double-dispatch
        if env
            .storage()
            .persistent()
            .has(&DataKey::ConfirmationSent(intent_hash.clone()))
        {
            return Err(PerihelionError::IntentFinalized);
        }

        let key = DataKey::Intent(intent_hash.clone());
        let mut rec: IntentRecord = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(PerihelionError::IntentNotFound)?;

        if rec.status != IntentStatus::Filled {
            return Err(PerihelionError::AlreadyFilled);
        }

        // The EVM escrow may open its local refund at deadline plus its
        // configured confirmation grace, whose protocol minimum is
        // MIN_CONFIRMATION_GRACE (30 minutes, equal to MIN_DISPATCH_WINDOW).
        // A FillConfirmed dispatched at that boundary would still need DVN
        // verification and executor delivery, so it could arrive after the EVM
        // refund opened and the solver would lose principal (issue #1067).
        // Refuse a Stellar dispatch after `deadline + MIN_DISPATCH_WINDOW - L`,
        // leaving a positive cross-chain latency budget before the earliest
        // possible EVM refund boundary.
        if env.ledger().timestamp() > dispatch_cutoff(rec.deadline) {
            return Err(PerihelionError::IntentExpired);
        }

        let solver = rec.solver.clone().ok_or(PerihelionError::IntentNotFound)?;
        let solver_evm = rec
            .solver_evm
            .clone()
            .ok_or(PerihelionError::IntentNotFound)?;

        // Dispatch FillConfirmed so the source escrow repays the solver.
        let fee_paid = Self::send_fill_confirmed(&env, &solver, &rec, &solver_evm, lz_fee)?;

        // Mark dispatch as sent to prevent double-dispatch
        env.storage()
            .persistent()
            .set(&DataKey::ConfirmationSent(intent_hash.clone()), &true);
        // Extend ConfirmationSent to MAX_TTL so it outlives record archival and
        // status() can return ConfirmationSent even after the IntentRecord is gone
        // (issue #284 / #29 retention-asymmetry invariant).
        env.storage().persistent().extend_ttl(
            &DataKey::ConfirmationSent(intent_hash.clone()),
            Self::max_ttl(&env) / 2,
            Self::max_ttl(&env),
        );

        rec.status = IntentStatus::ConfirmationSent;
        env.storage().persistent().set(&key, &rec);

        // Update solver reputation (PROPOSED Phase 3). Latency is measured from
        // the intent's registration ledger to the fill ledger (issue #1068), not
        // from the dispatch delay.
        let fill_latency = rec.fill_ledger.saturating_sub(rec.registered_ledger);
        Self::update_solver_reputation(&env, &solver, fill_latency)?;

        // Pay the dispatch keeper reward to the caller.  This mirrors the
        // cancel_expired_intent keeper reward (issue #173): it compensates any
        // third-party keeper who covered the LayerZero fee to push a stalled
        // FillConfirmed through, making the permissionless dispatch path
        // economically self-sustaining rather than relying on altruism.
        // The reward is paid after the dispatch is finalized so a failure here
        // does not roll back the confirmation.
        //
        // Only a stalled confirmation earns the reward: the solver dispatching
        // its own fill is never paid, and any other caller must wait until the
        // fill has been unconfirmed for DISPATCH_REWARD_GRACE_LEDGERS.
        let dispatch_reward: i128 = env
            .storage()
            .instance()
            .get(&DataKey::DispatchKeeperReward)
            .unwrap_or(0);
        let reward_eligible = caller != solver
            && env.ledger().sequence().saturating_sub(rec.fill_ledger)
                >= DISPATCH_REWARD_GRACE_LEDGERS;
        if dispatch_reward > 0 && reward_eligible {
            if let Some(native_token) = env.storage().instance().get(&DataKey::NativeToken) {
                token::TokenClient::new(&env, &native_token).transfer(
                    &env.current_contract_address(),
                    &caller,
                    &dispatch_reward,
                );
                env.events().publish(
                    (events::keeper_reward_paid(&env), intent_hash.clone()),
                    (caller.clone(), dispatch_reward),
                );
            } else {
                // native_token not yet configured: skip the reward and emit a
                // skipped event so the gap is observable off-chain, matching
                // the cancel_expired_intent behaviour.
                env.events().publish(
                    (events::keeper_reward_skipped(&env), intent_hash.clone()),
                    (caller.clone(), dispatch_reward),
                );
            }
        }

        env.events().publish(
            (events::confirmation_sent(&env), intent_hash),
            (solver, fee_paid),
        );
        Ok(())
    }

    /// Solver delivers `dest_asset` to the intent recipient and dispatches FillConfirmed
    /// in a single transaction. Convenience wrapper that calls deliver_intent internally
    /// and then dispatch_confirmation. For new code, consider calling deliver_intent and
    /// dispatch_confirmation separately to allow retry of the messaging layer (Issue #12).
    pub fn fill_intent(
        env: Env,
        solver: Address,
        solver_evm: BytesN<32>,
        intent_hash: BytesN<32>,
        fill_amount: i128,
        lz_fee: i128,
    ) -> Result<(), PerihelionError> {
        solver.require_auth();
        Self::require_not_paused(&env)?;

        let (key, mut rec) =
            Self::validate_and_stage_fill(&env, &solver, &solver_evm, &intent_hash, fill_amount)?;

        // Idempotency marker written before the outbound dispatch.
        env.storage()
            .persistent()
            .set(&DataKey::Settled(intent_hash.clone()), &true);

        // Prepare the record in memory through both state transitions. Since Soroban
        // calls are atomic, no external observer can see intermediate states between
        // writes. We write the full record exactly once, after send_fill_confirmed
        // succeeds, reducing storage cost by ~50% on the hot fill path.
        rec.status = IntentStatus::Filled;
        rec.solver = Some(solver.clone());
        rec.solver_evm = Some(solver_evm.clone());
        rec.fill_amount = fill_amount;
        rec.fill_ledger = env.ledger().sequence();

        // Interaction: deliver the destination asset from the solver to the user.
        token::TokenClient::new(&env, &rec.dest_asset).transfer(
            &solver,
            &rec.recipient,
            &fill_amount,
        );

        // Dispatch FillConfirmed so the source escrow repays the solver.
        let fee_paid = Self::send_fill_confirmed(&env, &solver, &rec, &solver_evm, lz_fee)?;

        // Single persistent write with final status after all interactions succeed.
        rec.status = IntentStatus::ConfirmationSent;
        env.storage().persistent().set(&key, &rec);

        // Write the ConfirmationSent marker so status() can distinguish
        // ConfirmationSent from Filled-but-undispatched (issue #284), and extend
        // it to MAX_TTL so it survives record archival alongside Settled.
        env.storage()
            .persistent()
            .set(&DataKey::ConfirmationSent(intent_hash.clone()), &true);

        // Update solver reputation (PROPOSED Phase 3) — issue #709: fill_intent must emit
        // confirmation_sent and update reputation like dispatch_confirmation does.
        // Latency is measured from the intent's registration ledger to the fill
        // ledger (issue #1068), not from the just-set fill_ledger (always 0).
        let fill_latency = rec.fill_ledger.saturating_sub(rec.registered_ledger);
        Self::update_solver_reputation(&env, &solver, fill_latency)?;

        // Refresh TTLs touched by this call.
        let bump = Self::ttl_for_deadline(&env, rec.deadline);
        env.storage().persistent().extend_ttl(&key, bump / 2, bump);
        env.storage().persistent().extend_ttl(
            &DataKey::Settled(intent_hash.clone()),
            Self::max_ttl(&env) / 2,
            Self::max_ttl(&env),
        );
        env.storage().persistent().extend_ttl(
            &DataKey::ConfirmationSent(intent_hash.clone()),
            Self::max_ttl(&env) / 2,
            Self::max_ttl(&env),
        );
        Self::bump_instance(&env);

        env.events().publish(
            (events::FILLED, intent_hash.clone()),
            (solver.clone(), rec.dest_asset, fill_amount, rec.src_eid),
        );

        // Emit confirmation_sent event — issue #709: this event is needed for off-chain
        // reconciliation to know the repayment message has been dispatched. The
        // actual fee paid is included for reconciliation (issue #1066).
        env.events().publish(
            (events::confirmation_sent(&env), intent_hash),
            (solver, fee_paid),
        );
        Ok(())
    }

    // --- Cancellation ----------------------------------------------------------

    /// Cancel an intent whose deadline passed without a fill and notify the
    /// source chain to refund the user. Permissionless (caller funds the LayerZero message).
    /// If a keeper reward is configured (issue #173), the caller receives a refund to incentivize
    /// timely cancellation and improve refund liveness.
    ///
    /// Note: This is an exit path — it refunds a user by dispatching a message and cannot
    /// increase exposure. A pause halting this path would strand users' funds with no recovery,
    /// so it remains available even during a global pause (issue #288).
    ///
    /// # Keeper reward (issue #173)
    /// When `keeper_reward > 0`, the contract pays the caller a refund of XLM stroops,
    /// compensating for the LayerZero fee. This incentivizes third parties (keepers) to
    /// monitor and refund expired intents, improving protocol liveness. The reward is paid
    /// from the contract's balance (funded by admin pre-deposit or user-prepaid tips).
    /// If the contract has insufficient XLM to pay the reward, the call fails and the
    /// cancellation does not proceed.
    pub fn cancel_expired_intent(
        env: Env,
        caller: Address,
        intent_hash: BytesN<32>,
        lz_fee: i128,
    ) -> Result<(), PerihelionError> {
        Self::bump_instance(&env);
        caller.require_auth();

        // Cancelled marker: already cancelled — terminal, return IntentFinalized.
        if env
            .storage()
            .persistent()
            .has(&DataKey::Cancelled(intent_hash.clone()))
        {
            return Err(PerihelionError::IntentFinalized);
        }

        // Settled marker: intent was filled — return AlreadyFilled so callers can
        // distinguish "nothing to cancel" from "already cancelled".
        if env
            .storage()
            .persistent()
            .has(&DataKey::Settled(intent_hash.clone()))
        {
            return Err(PerihelionError::AlreadyFilled);
        }

        let key = DataKey::Intent(intent_hash.clone());
        let mut rec: IntentRecord = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(PerihelionError::IntentNotFound)?;

        // Belt-and-suspenders: status check covers edge cases where markers lag.
        if rec.status != IntentStatus::Locked {
            return Err(match rec.status {
                IntentStatus::Filled | IntentStatus::ConfirmationSent => {
                    PerihelionError::AlreadyFilled
                }
                _ => PerihelionError::IntentFinalized,
            });
        }
        if env.ledger().timestamp() < rec.deadline {
            return Err(PerihelionError::DeadlineNotPassed);
        }

        rec.status = IntentStatus::Cancelled;
        env.storage().persistent().set(&key, &rec);
        env.storage()
            .persistent()
            .set(&DataKey::Cancelled(intent_hash.clone()), &true);
        env.storage().persistent().extend_ttl(
            &DataKey::Cancelled(intent_hash.clone()),
            Self::max_ttl(&env) / 2,
            Self::max_ttl(&env),
        );
        Self::record_cancel_reason(&env, &intent_hash, CANCEL_REASON_EXPIRED as u32);

        let fee_paid =
            Self::send_cancel(&env, &caller, &rec, types::CANCEL_REASON_EXPIRED, lz_fee)?;

        // Pay the configured keeper reward after cancellation bookkeeping. Soroban
        // invocations are atomic: if this transfer fails because the reserve is
        // underfunded, the cancellation is rolled back too.
        let keeper_reward: i128 = env
            .storage()
            .instance()
            .get(&DataKey::KeeperReward)
            .unwrap_or(0);
        if keeper_reward > 0 {
            // Retrieve the native token address from storage. Issue #173.
            if let Some(native_token) = env.storage().instance().get(&DataKey::NativeToken) {
                // Transfer the keeper reward using the idiomatic TokenClient pattern.
                // The contract is the sender; the caller is the recipient.
                token::TokenClient::new(&env, &native_token).transfer(
                    &env.current_contract_address(),
                    &caller,
                    &keeper_reward,
                );
                // Emit an observable event for the reward payout. Issue #173.
                env.events().publish(
                    (events::keeper_reward_paid(&env), intent_hash.clone()),
                    (caller.clone(), keeper_reward),
                );
            } else {
                // native_token is not configured: skip the reward rather than
                // failing the cancellation. This allows deployment to proceed
                // before the native token address is set, though keeper rewards
                // will not be paid. Operators must call set_native_token and
                // then re-enable rewards via set_keeper_reward.
                //
                // Emit an event so this misconfigured state (a positive
                // keeper_reward advertised via the view but not payable) is
                // observable off-chain instead of failing silently — a keeper
                // that funded the LayerZero fee expecting this reward would
                // otherwise have no signal explaining the missing payout.
                env.events().publish(
                    (events::keeper_reward_skipped(&env), intent_hash.clone()),
                    (caller.clone(), keeper_reward),
                );
            }
        }

        env.events().publish(
            (events::CANCELLED, intent_hash),
            (rec.src_eid, rec.deadline, fee_paid),
        );
        Ok(())
    }

    /// Push a cross-chain CancelIntent for an intent whose registration was
    /// rejected by the rolling-window value cap (#1062). Permissionless: the
    /// user or any keeper may call it, funding the LayerZero message, so the
    /// EVM lock is refunded well before the local timeout instead of waiting
    /// for `deadline + confirmationGrace`.
    ///
    /// The intent must carry a terminal `Cancelled` marker (written by
    /// `on_fill_instruction` on a breach) and must not have a live
    /// `IntentRecord` — a registered intent is cancelled through
    /// `cancel_expired_intent` instead. The CancelIntent is dispatched with
    /// `CANCEL_REASON_INVALID`, matching the reason recorded at rejection.
    ///
    /// Emits `cancelled` with `(src_eid, deadline)` where `deadline` is 0 since
    /// no record exists for a rejected intent.
    pub fn cancel_rejected_intent(
        env: Env,
        caller: Address,
        intent_hash: BytesN<32>,
        lz_fee: i128,
    ) -> Result<(), PerihelionError> {
        Self::bump_instance(&env);
        caller.require_auth();

        // Only a rejected (tombstoned) intent may use this path.
        if !env
            .storage()
            .persistent()
            .has(&DataKey::Cancelled(intent_hash.clone()))
        {
            return Err(PerihelionError::IntentNotFound);
        }
        // A live record means the intent was registered; use cancel_expired_intent.
        if env
            .storage()
            .persistent()
            .has(&DataKey::Intent(intent_hash.clone()))
        {
            return Err(PerihelionError::AlreadyFilled);
        }

        // The return-path eid is the transport origin recorded at rejection. It is
        // removed once the CancelIntent is dispatched, so the refund goes out once.
        let src_eid: u32 = env
            .storage()
            .persistent()
            .get(&DataKey::RejectedEid(intent_hash.clone()))
            .ok_or(PerihelionError::IntentNotFound)?;

        let message = encode_cancel_intent(&env, &intent_hash, types::CANCEL_REASON_INVALID);
        Self::dispatch(&env, &caller, src_eid, message, lz_fee)?;
        env.storage()
            .persistent()
            .remove(&DataKey::RejectedEid(intent_hash.clone()));

        env.events()
            .publish((events::CANCELLED, intent_hash), (src_eid, 0u64));
        Ok(())
    }

    // --- Views -----------------------------------------------------------------

    /// Current admin address.
    pub fn admin(env: Env) -> Result<Address, PerihelionError> {
        Self::require_admin(&env)
    }

    /// Hot guardian address, if one has been configured.
    pub fn guardian(env: Env) -> Option<Address> {
        env.storage().instance().get(&DataKey::Guardian)
    }

    /// Reason code recorded when the intent was cancelled (`CANCEL_REASON_*`),
    /// or `None` if it has not been cancelled.
    pub fn get_cancel_reason(env: Env, intent_hash: BytesN<32>) -> Option<u32> {
        env.storage()
            .persistent()
            .get(&DataKey::CancelReason(intent_hash))
    }

    /// Remember the origin eid of a rejected intent so its refund can be dispatched.
    fn record_rejected_eid(env: &Env, intent_hash: &BytesN<32>, src_eid: u32) {
        let key = DataKey::RejectedEid(intent_hash.clone());
        env.storage().persistent().set(&key, &src_eid);
        env.storage()
            .persistent()
            .extend_ttl(&key, Self::max_ttl(env) / 2, Self::max_ttl(env));
    }

    /// Persist the cancel reason next to the `Cancelled` marker, with the same TTL.
    fn record_cancel_reason(env: &Env, intent_hash: &BytesN<32>, reason: u32) {
        let key = DataKey::CancelReason(intent_hash.clone());
        env.storage().persistent().set(&key, &reason);
        env.storage()
            .persistent()
            .extend_ttl(&key, Self::max_ttl(env) / 2, Self::max_ttl(env));
    }

    /// True if the intent has been settled (filled).
    pub fn is_settled(env: Env, intent_hash: BytesN<32>) -> bool {
        env.storage()
            .persistent()
            .has(&DataKey::Settled(intent_hash))
    }

    /// True if the intent has been cancelled.
    pub fn is_cancelled(env: Env, intent_hash: BytesN<32>) -> bool {
        env.storage()
            .persistent()
            .has(&DataKey::Cancelled(intent_hash))
    }

    /// Fetch the full intent record, if registered.
    ///
    /// **Retention asymmetry (issue #29):** `get_intent` reads the full
    /// `IntentRecord` from persistent storage, which is retained only to
    /// `ttl_for_deadline(deadline)` (the intent's deadline + GRACE_LEDGERS,
    /// clamped to MAX_TTL). The terminal idempotency markers `Settled` and
    /// `Cancelled` are bumped to a full `MAX_TTL` on every terminal
    /// transition, so they outlive the record.
    ///
    /// Consequence: after the grace window the record may be archived while
    /// `is_settled` / `is_cancelled` still return `true`. A consumer that
    /// treats `get_intent == None` as "intent never existed / still pending"
    /// will be wrong for aged, settled/cancelled intents.
    ///
    /// **For authoritative terminal state use [`status`], which consults the
    /// durable markers first and falls back to the record only if no marker is
    /// set.** Never rely on `get_intent == None` alone to conclude an intent is
    /// unsettled; always call `status` or check the markers directly.
    pub fn get_intent(env: Env, intent_hash: BytesN<32>) -> Option<IntentRecord> {
        env.storage()
            .persistent()
            .get(&DataKey::Intent(intent_hash))
    }

    /// Combined, authoritative intent status view (issue #29, #284).
    ///
    /// Consults the durable idempotency markers first (they survive record
    /// archival), then falls back to the live `IntentRecord`. Returns:
    ///
    /// - `IntentStatus::ConfirmationSent` — `ConfirmationSent` marker is set;
    ///   `dispatch_confirmation` (or `fill_intent`) has successfully dispatched
    ///   the cross-chain FillConfirmed message.
    /// - `IntentStatus::Filled` — `Settled` marker is set but `ConfirmationSent`
    ///   marker is absent; the solver delivered the asset on Stellar via
    ///   `deliver_intent` but `dispatch_confirmation` has not yet been called.
    ///   The solver is not yet repaid on the source chain. Callers should invoke
    ///   `dispatch_confirmation` to push the confirmation through.
    /// - `IntentStatus::Cancelled` — `Cancelled` marker is set.
    /// - The `IntentRecord::status` value — if the record is still live and no
    ///   terminal marker exists yet (e.g. `Locked`, `Filled` before dispatch).
    /// - `None` — neither a marker nor a live record exists. The intent hash
    ///   was never registered on this contract, or the record was archived
    ///   before a terminal marker was written (should not occur under normal
    ///   operation, but callers must handle it).
    ///
    /// **Integrators: always call `status` for terminal-state queries.** Do not
    /// use `get_intent == None` as a proxy for "unknown or pending".
    pub fn status(env: Env, intent_hash: BytesN<32>) -> Option<IntentStatus> {
        let p = env.storage().persistent();
        // Check ConfirmationSent first: FillConfirmed has been dispatched.
        if p.has(&DataKey::ConfirmationSent(intent_hash.clone())) {
            return Some(IntentStatus::ConfirmationSent);
        }
        // Settled without ConfirmationSent: deliver_intent ran but
        // dispatch_confirmation has not yet been called (issue #284).
        if p.has(&DataKey::Settled(intent_hash.clone())) {
            return Some(IntentStatus::Filled);
        }
        if p.has(&DataKey::Cancelled(intent_hash.clone())) {
            return Some(IntentStatus::Cancelled);
        }
        // Fall back to the live record for pre-terminal states.
        p.get::<DataKey, IntentRecord>(&DataKey::Intent(intent_hash))
            .map(|r| r.status)
    }

    /// Batch view: return the subset of `intent_hashes` that are currently in
    /// `Filled` status — i.e. `deliver_intent` has been called but
    /// `dispatch_confirmation` has not yet been called.
    ///
    /// This is the **first-class monitoring query for the filled-but-undispatched
    /// risk** described in the solver runbook. Operators and keepers call this
    /// periodically (or on every new confirmed fill event) to discover intents
    /// that need a keeper dispatch, then call `dispatch_confirmation` for each.
    ///
    /// # Why a batch view rather than on-chain iteration
    /// Soroban persistent storage is not enumerable by key prefix, so the
    /// contract cannot return *all* undispatched intents without an external
    /// index. Instead, this view accepts the list of hashes the caller already
    /// knows about (from the mempool event stream or a local database) and
    /// filters it down to those needing dispatch. This keeps the contract simple
    /// and resource-bounded while giving operators exactly the tool they need.
    ///
    /// # Input limit (issue #1075)
    /// The `intent_hashes` vector is processed in-contract and each hash costs
    /// two persistent `has` lookups, so the input is capped at `MAX_LIST_BATCH`
    /// (100) hashes per invocation. A larger input is rejected with
    /// `BatchTooLarge` instead of failing with an opaque instruction-budget
    /// error. Callers batch their backlog in chunks of at most `MAX_LIST_BATCH`.
    ///
    /// # Errors
    /// - `BatchTooLarge` if `intent_hashes.len() > MAX_LIST_BATCH`
    pub fn list_undispatched_intents(
        env: Env,
        intent_hashes: soroban_sdk::Vec<BytesN<32>>,
    ) -> Result<soroban_sdk::Vec<BytesN<32>>, PerihelionError> {
        if intent_hashes.len() > MAX_LIST_BATCH {
            return Err(PerihelionError::BatchTooLarge);
        }
        let p = env.storage().persistent();
        let mut out = soroban_sdk::Vec::new(&env);
        for h in intent_hashes.iter() {
            // Filled = Settled marker present AND ConfirmationSent marker absent.
            if p.has(&DataKey::Settled(h.clone())) && !p.has(&DataKey::ConfirmationSent(h.clone()))
            {
                out.push_back(h);
            }
        }
        Ok(out)
    }

    /// Quote the LayerZero native fee required to dispatch an outbound message
    /// to `dst_eid` (the source-chain EVM escrow). Solvers and keepers MUST
    /// call this before `fill_intent` / `cancel_expired_intent` and pass the
    /// returned value (with a small buffer for fee fluctuation) as `lz_fee`.
    ///
    /// Passing a `lz_fee` below the quoted amount will return
    /// `InsufficientLzFee` from `dispatch`, before any irreversible effect
    /// (token delivery or cancellation) is performed.
    ///
    /// The `message` parameter is a pre-encoded LayerZero payload. Passing a
    /// zero-length message yields a floor (the cheapest possible quote) and
    /// MUST NOT be used for sizing. Instead, quote with a payload of the exact
    /// length of the message type being dispatched, or use the size-specific
    /// helpers `quote_fill_confirmed_fee` and `quote_cancel_fee`.
    pub fn quote_lz_fee(
        env: Env,
        dst_eid: u32,
        message: soroban_sdk::Bytes,
    ) -> Result<i128, PerihelionError> {
        let receiver: BytesN<32> = env
            .storage()
            .instance()
            .get(&DataKey::Peer(dst_eid))
            .ok_or(PerihelionError::UntrustedPeer)?;
        let endpoint = Self::require_endpoint(&env)?;
        let params = MessagingParams {
            dst_eid,
            receiver,
            message,
            options: Self::enforced_options(&env, dst_eid),
            pay_in_lz_token: false,
        };
        Ok(EndpointClient::new(&env, &endpoint).quote(&params))
    }

    /// Quote the LayerZero native fee required to dispatch a FillConfirmed message
    /// to `dst_eid` (the source-chain EVM escrow).
    pub fn quote_fill_confirmed_fee(env: Env, dst_eid: u32) -> Result<i128, PerihelionError> {
        let dummy_message =
            soroban_sdk::Bytes::from_slice(&env, &[0u8; FILL_CONFIRMED_LENGTH as usize]);
        Self::quote_lz_fee(env, dst_eid, dummy_message)
    }

    /// Quote the LayerZero native fee required to dispatch a CancelIntent message
    /// to `dst_eid` (the source-chain EVM escrow).
    pub fn quote_cancel_fee(env: Env, dst_eid: u32) -> Result<i128, PerihelionError> {
        let dummy_message =
            soroban_sdk::Bytes::from_slice(&env, &[0u8; CANCEL_INTENT_LENGTH as usize]);
        Self::quote_lz_fee(env, dst_eid, dummy_message)
    }

    /// Current trusted endpoint.
    pub fn endpoint(env: Env) -> Result<Address, PerihelionError> {
        Self::require_endpoint(&env)
    }

    /// Whether the contract is paused. A guardian-initiated pause auto-expires
    /// after `GUARDIAN_PAUSE_TTL` (issue #1072).
    pub fn is_paused(env: Env) -> bool {
        if !env
            .storage()
            .instance()
            .get(&DataKey::Paused)
            .unwrap_or(false)
        {
            return false;
        }
        if let Some(expiry) = env
            .storage()
            .instance()
            .get::<DataKey, u64>(&DataKey::GuardianPauseExpiry)
        {
            if env.ledger().timestamp() >= expiry {
                return false;
            }
        }
        true
    }

    /// Whether the given source-chain corridor is individually paused.
    pub fn is_eid_paused(env: Env, eid: u32) -> bool {
        env.storage()
            .persistent()
            .get(&DataKey::PausedEid(eid))
            .unwrap_or(false)
    }

    /// Current keeper reward in stroops, paid to callers of `cancel_expired_intent`.
    /// Zero means the keeper incentive is disabled and refunds are self-serve only (issue #173).
    pub fn keeper_reward(env: Env) -> i128 {
        env.storage()
            .instance()
            .get(&DataKey::KeeperReward)
            .unwrap_or(0)
    }

    /// Current dispatch keeper reward in stroops, paid to callers of `dispatch_confirmation`.
    /// Zero means the dispatch incentive is disabled (default); set via
    /// `set_dispatch_keeper_reward`. A non-zero value incentivises third-party
    /// keepers to push stalled FillConfirmed messages through, recovering solver
    /// capital when the original solver is unable to complete the dispatch.
    /// The reward is only paid to a caller other than the solver, once the fill
    /// is `DISPATCH_REWARD_GRACE_LEDGERS` old.
    pub fn dispatch_keeper_reward(env: Env) -> i128 {
        env.storage()
            .instance()
            .get(&DataKey::DispatchKeeperReward)
            .unwrap_or(0)
    }

    /// Get the per-intent maximum amount cap. Returns 0 if unlimited (issue #286).
    /// Get the per-asset maximum for a single intent. Returns 0 if unlimited (issue #145).
    pub fn get_max_intent_amount(env: Env, token: Address) -> i128 {
        env.storage()
            .instance()
            .get(&DataKey::MaxIntentAmount(token))
            .unwrap_or(0)
    }

    /// Get the rolling-window duration in seconds per asset. Returns 0 if disabled (issue #286).
    pub fn get_rolling_window_duration(env: Env, token: Address) -> u64 {
        env.storage()
            .instance()
            .get(&DataKey::RollingWindowDuration(token))
            .unwrap_or(0)
    }

    /// Get the rolling-window cap per asset. Returns 0 if unlimited (issue #286).
    pub fn get_rolling_window_cap(env: Env, token: Address) -> i128 {
        env.storage()
            .instance()
            .get(&DataKey::RollingWindowCap(token))
            .unwrap_or(0)
    }

    /// Check if the rolling-window cap has been triggered. Returns true if breached (issue #286).
    pub fn is_rolling_window_cap_triggered(env: Env, token: Address) -> bool {
        env.storage()
            .instance()
            .get(&DataKey::RollingWindowTriggered(token))
            .unwrap_or(false)
    }

    /// Get the earliest timestamp at which the rolling-window cap can be reset for an asset.
    /// Returns None if not triggered (issue #286). Named `get_rolling_window_reset_at`
    /// because Soroban caps contract function names at 32 characters.
    pub fn get_rolling_window_reset_at(env: Env, token: Address) -> Option<u64> {
        env.storage()
            .instance()
            .get(&DataKey::RollingWindowResetEarliestAt(token))
    }

    /// PROPOSED Phase 3: Fetch aggregate reputation metrics for a solver.
    /// Returns None if the solver has never filled an intent.
    pub fn get_solver_reputation(env: Env, solver: Address) -> Option<SolverReputationRecord> {
        env.storage()
            .persistent()
            .get(&DataKey::SolverReputation(solver))
    }
}

/// Typed inbound entrypoint, kept in its own `#[contractimpl]` block because the
/// macro cannot gate a single method behind `#[cfg]`.
#[cfg(any(test, feature = "typed-inbound"))]
#[contractimpl]
impl Perihelion {
    /// LayerZero receive hook for an already-typed message. Callable only by the
    /// configured endpoint, and only for messages from the registered peer on
    /// `origin.src_eid`. Replay-guarded by a lazy-nonce high-water mark.
    /// Dispatches on the message variant.
    ///
    /// This is the typed half of the inbound boundary. When the endpoint hands
    /// the contract the raw LayerZero `message` bytes instead of an ABI-marshalled
    /// `LzMessage`, use [`Self::lz_receive_bytes`], which decodes those bytes with
    /// the same codec the differential-fuzz harness exercises and then dispatches
    /// through the same `apply_inbound` path.
    pub fn lz_receive(
        env: Env,
        origin: Origin,
        _guid: BytesN<32>,
        message: LzMessage,
    ) -> Result<(), PerihelionError> {
        Self::bump_instance(&env);
        Self::authorize_inbound(&env, &origin)?;
        Self::apply_inbound(&env, &origin, message)
    }
}

// --- Private helpers (not contract entrypoints) -------------------------------

impl Perihelion {
    fn require_admin(env: &Env) -> Result<Address, PerihelionError> {
        env.storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(PerihelionError::NotInitialized)
    }

    /// Authenticate an inbound message: the caller must be the configured
    /// endpoint and the sender must be the registered peer for the origin eid.
    ///
    /// Shared by the typed and raw-bytes receive entrypoints so neither can drift
    /// from the other's trust boundary (issue #722).
    fn authorize_inbound(env: &Env, origin: &Origin) -> Result<(), PerihelionError> {
        // Only the endpoint may deliver messages.
        Self::require_endpoint(env)?.require_auth();

        // The sender must be our registered peer for this source endpoint id.
        let expected: BytesN<32> = env
            .storage()
            .instance()
            .get(&DataKey::Peer(origin.src_eid))
            .ok_or(PerihelionError::UntrustedPeer)?;
        if expected != origin.sender {
            return Err(PerihelionError::UntrustedPeer);
        }
        Ok(())
    }

    /// Apply an authenticated inbound message: pause gate, nonce guard, handler.
    ///
    /// Lazy-nonce replay guard (unordered delivery).
    /// NOTE: Pause checks are intentionally placed before nonce consumption.
    /// If paused, the message is rejected without advancing the nonce, so it
    /// can be re-delivered once unpaused. This is critical for correctness:
    /// a rejected message must remain re-deliverable.
    fn apply_inbound(
        env: &Env,
        origin: &Origin,
        message: LzMessage,
    ) -> Result<(), PerihelionError> {
        match message {
            LzMessage::FillInstruction(fi) => {
                // FillInstruction registers new intents, so it's blocked by pause.
                Self::require_eid_not_paused(env, origin.src_eid)?;
                Self::accept_nonce(env, origin.src_eid, origin.nonce)?;
                match Self::on_fill_instruction(env, origin.src_eid, fi) {
                    Ok(()) => Ok(()),
                    // Deterministic policy rejections are terminal: the nonce is
                    // already consumed above, so tombstone the intent and
                    // acknowledge the packet instead of leaving it retryable
                    // forever (issue #1063). Transport/auth errors still revert.
                    Err(e) if Self::is_deterministic_policy_rejection(e) => {
                        // `on_fill_instruction` consumed `fi`; recover the hash
                        // from the error path by re-reading it is not possible,
                        // so the rejection helper is invoked inside
                        // `on_fill_instruction` itself. Reaching here means the
                        // rejection was already recorded; just acknowledge.
                        Err(e)
                    }
                    Err(e) => Err(e),
                }
            }
            LzMessage::Cancel(ci) => {
                // CancelIntent is an exit path — it unwinds existing intents and
                // remains available even during pause to prevent fund stranding.
                Self::accept_nonce(env, origin.src_eid, origin.nonce)?;
                Self::on_cancel_inbound(env, origin.src_eid, ci)
            }
        }
    }

    /// See [`Self::resolve_dest_asset`] and `asset.rs`.
    fn resolve_dest_asset_id(env: &Env, asset_id: &Bytes) -> Result<Address, PerihelionError> {
        let len = asset_id.len() as usize;
        if len > asset::MAX_DEST_ASSET_LEN {
            return Err(PerihelionError::InvalidDestAsset);
        }
        let mut buf = [0u8; asset::MAX_DEST_ASSET_LEN];
        asset_id.copy_into_slice(&mut buf[..len]);
        match asset::parse(&buf[..len]).ok_or(PerihelionError::InvalidDestAsset)? {
            asset::DestAsset::Native => env
                .storage()
                .instance()
                .get(&DataKey::NativeToken)
                .ok_or(PerihelionError::NotInitialized),
            asset::DestAsset::Classic { code, issuer } => {
                // Issue #1077: `deployed_address()` derives the deterministic
                // SAC address whether or not the Stellar Asset Contract has
                // ever been deployed. Registering an intent against a
                // non-existent SAC would succeed here and then make every
                // fill/deliver fail at `TokenClient::transfer`, stranding the
                // intent. Probe the contract with a cheap `decimals()` call so
                // a missing SAC is rejected deterministically at registration
                // (and by `resolve_dest_asset` pre-flight checks).
                let sac = env
                    .deployer()
                    .with_stellar_asset(asset::classic_asset_xdr(env, code, &issuer))
                    .deployed_address();
                if token::TokenClient::new(env, &sac).try_decimals().is_err() {
                    return Err(PerihelionError::DestAssetSacNotDeployed);
                }
                Ok(sac)
            }
            asset::DestAsset::Contract => {
                // `parse` validated the strkey, so this cannot trap.
                let token = Address::from_string_bytes(asset_id);
                if env
                    .storage()
                    .persistent()
                    .has(&DataKey::AllowedDestToken(token.clone()))
                {
                    Ok(token)
                } else {
                    Err(PerihelionError::UnsupportedDestAsset)
                }
            }
        }
    }

    fn require_endpoint(env: &Env) -> Result<Address, PerihelionError> {
        env.storage()
            .instance()
            .get(&DataKey::Endpoint)
            .ok_or(PerihelionError::NotInitialized)
    }

    fn require_not_paused(env: &Env) -> Result<(), PerihelionError> {
        // A guardian pause auto-expires after GUARDIAN_PAUSE_TTL (issue #1072).
        if env
            .storage()
            .instance()
            .get(&DataKey::Paused)
            .unwrap_or(false)
        {
            if let Some(expiry) = env
                .storage()
                .instance()
                .get::<DataKey, u64>(&DataKey::GuardianPauseExpiry)
            {
                if env.ledger().timestamp() >= expiry {
                    return Ok(());
                }
            }
            return Err(PerihelionError::ContractPaused);
        }
        Ok(())
    }

    /// Check neither the global pause nor the per-eid corridor pause.
    fn require_eid_not_paused(env: &Env, eid: u32) -> Result<(), PerihelionError> {
        Self::require_not_paused(env)?;
        if env
            .storage()
            .persistent()
            .get(&DataKey::PausedEid(eid))
            .unwrap_or(false)
        {
            return Err(PerihelionError::ContractPaused);
        }
        Ok(())
    }

    fn is_finalized(env: &Env, intent_hash: &BytesN<32>) -> bool {
        let p = env.storage().persistent();
        p.has(&DataKey::Settled(intent_hash.clone()))
            || p.has(&DataKey::Cancelled(intent_hash.clone()))
    }

    /// Accept a nonce exactly once, regardless of delivery order. Uses an
    /// unbounded per-`(eid, word_index)` bitmap that mirrors the EVM
    /// `_inboundNonceBitmap[srcEid][wordIndex]` layout (issue #285), plus a
    /// per-eid low-water mark that bounds its storage footprint (issue #718).
    ///
    /// A nonce `n` is tracked at:
    ///   word_index = n / 64
    ///   bit_index  = n % 64
    ///
    /// Each storage word covers 64 consecutive nonces. Words are created lazily
    /// on first use and discarded by `prune_nonce_words` once every nonce they
    /// cover is provably consumed, so messages from any in-flight delivery
    /// window are always accepted exactly once while storage stays bounded.
    ///
    /// Storage cost is one persistent entry per 64 nonces **above the pruned
    /// floor** only: a nonce `n < InboundNonceFloor(eid)` is rejected outright
    /// by the floor comparison below — its bitmap word cannot re-open it, so
    /// that word need not exist (issue #718).
    ///
    /// This is the **LayerZero transport nonce** guard — distinct from the
    /// `Intent.nonce` 256-bit random field in the EIP-712 payload (collision
    /// prevention only). The application-layer idempotency guard is the
    /// `Settled` / `Cancelled` persistent markers. See §11 in
    /// `docs/TECHNICAL-ARCHITECTURE.md`.
    fn accept_nonce(env: &Env, eid: u32, nonce: u64) -> Result<(), PerihelionError> {
        if nonce == 0 {
            return Err(PerihelionError::StaleNonce);
        }

        // Low-water mark (issue #718): every nonce below the floor was fully
        // consumed and its bitmap word (if any) pruned, so it is rejected by
        // this comparison alone — no bitmap lookup, and no way for a pruned
        // word to re-open it to replay.
        let floor: u64 = env
            .storage()
            .instance()
            .get(&DataKey::InboundNonceFloor(eid))
            .unwrap_or(0);
        if nonce < floor {
            return Err(PerihelionError::StaleNonce);
        }

        let word_index: u64 = nonce / 64;
        let bit_index: u32 = (nonce % 64) as u32;
        let bit: u64 = 1u64 << bit_index;

        let ps = env.storage().persistent();
        let word_key = DataKey::InboundNonceWord(eid, word_index);
        let mut word: u64 = ps.get(&word_key).unwrap_or(0);

        if word & bit != 0 {
            // Nonce already consumed — reject as stale/replay.
            return Err(PerihelionError::StaleNonce);
        }

        word |= bit;
        ps.set(&word_key, &word);
        // REPLAY-SAFETY: archival of this entry re-opens the 64 nonces it
        // covers. Always extend TTL to MAX_TTL so the word outlives any
        // realistic in-flight delivery window.
        ps.extend_ttl(&word_key, Self::max_ttl(env) / 2, Self::max_ttl(env));
        Ok(())
    }

    /// Check per-intent and rolling-window value caps for a specific asset.
    ///
    /// Returns `Ok(true)` when the intent is within both caps and may be
    /// registered. A rolling-window breach latches the breaker and returns
    /// `Ok(false)`: the caller acknowledges the message without registering an
    /// intent. It must not return `Err`, because Soroban rolls back every storage
    /// write of an invocation that fails, which would discard the latch (#904).
    /// While latched, every call fails with `RollingWindowCapTriggered` until
    /// `reset_rolling_window_cap`.
    ///
    /// The breaching amount is compared against the cap **before** the bucket is
    /// mutated, so a rejected intent never counts towards the window (#1062).
    ///
    /// # Parameters
    /// - `asset`: the destination asset address to check caps for (issue #929)
    /// - `amount`: the intent amount to validate
    fn enforce_value_caps(
        env: &Env,
        asset: &Address,
        amount: i128,
    ) -> Result<bool, PerihelionError> {
        let storage = env.storage().instance();

        // Check 1: Per-intent maximum per asset
        if let Some(max_amount) =
            storage.get::<DataKey, i128>(&DataKey::MaxIntentAmount(asset.clone()))
        {
            if max_amount > 0 && amount > max_amount {
                return Err(PerihelionError::ExceedsMaxIntentAmount);
            }
        }

        // Check 2: Rolling-window cap (disabled if duration is zero)
        if let Some(duration) =
            storage.get::<DataKey, u64>(&DataKey::RollingWindowDuration(asset.clone()))
        {
            if duration > 0 {
                if let Some(cap) =
                    storage.get::<DataKey, i128>(&DataKey::RollingWindowCap(asset.clone()))
                {
                    if cap > 0 {
                        // A tripped breaker stays tripped until an admin resets it.
                        if storage
                            .get::<DataKey, bool>(&DataKey::RollingWindowTriggered(asset.clone()))
                            .unwrap_or(false)
                        {
                            return Err(PerihelionError::RollingWindowCapTriggered);
                        }

                        // Calculate current window start. Each window spans [windowStart, windowStart + duration).
                        let now = env.ledger().timestamp();
                        let window_start = (now / duration) * duration;

                        // Advance memoized window if time has moved to a new bucket.
                        let latest_window_start = storage
                            .get::<DataKey, u64>(&DataKey::LatestWindowStart(asset.clone()))
                            .unwrap_or(0);
                        if window_start > latest_window_start {
                            storage.set(&DataKey::LatestWindowStart(asset.clone()), &window_start);
                            // Leaving the memoized window: drop its bucket so that at most
                            // one bucket exists, however many quiet windows pass (#905).
                            storage.remove(&DataKey::RollingWindowBucket(
                                asset.clone(),
                                latest_window_start,
                            ));
                        }

                        // Compare this intent's amount against the cap BEFORE
                        // mutating the bucket, so a rejected amount is never
                        // recorded (#1062). The bucket holds accepted amounts only.
                        let current_accumulated = storage
                            .get::<DataKey, i128>(&DataKey::RollingWindowBucket(
                                asset.clone(),
                                window_start,
                            ))
                            .unwrap_or(0);
                        let accumulated = current_accumulated
                            .checked_add(amount)
                            .ok_or(PerihelionError::ArithmeticError)?;

                        if accumulated > cap {
                            // Latch the breaker as a successful state transition. The message
                            // is acknowledged with `Ok(false)` so these writes persist.
                            // The bucket is left untouched: `accumulated` is only the
                            // hypothetical total including the rejected amount.
                            storage.set(&DataKey::RollingWindowTriggered(asset.clone()), &true);
                            storage.set(
                                &DataKey::RollingWindowResetEarliestAt(asset.clone()),
                                &now.checked_add(duration)
                                    .ok_or(PerihelionError::ArithmeticError)?,
                            );
                            env.events().publish(
                                (events::rolling_window_cap_triggered(env),),
                                (window_start, accumulated),
                            );
                            return Ok(false);
                        }

                        // Accepted: record the amount in the window bucket.
                        storage.set(
                            &DataKey::RollingWindowBucket(asset.clone(), window_start),
                            &accumulated,
                        );
                    }
                }
            }
        }

        Ok(true)
    }

    fn on_fill_instruction(
        env: &Env,
        transport_src_eid: u32,
        fi: FillInstruction,
    ) -> Result<(), PerihelionError> {
        // The source eid of the intent is always the transport-authenticated origin
        // (`transport_src_eid`). The FillInstruction body carries no eid: offset 34
        // is `reserved` and the decoder ignores it, so there is no body-declared
        // value that could route FillConfirmed/CancelIntent to a different chain
        // than the one that locked the funds (#1051).
        let key = DataKey::Intent(fi.intent_hash.clone());
        // Idempotent: ignore re-delivery of a known or finalized intent.
        if Self::is_finalized(env, &fi.intent_hash) || env.storage().persistent().has(&key) {
            return Ok(());
        }
        if fi.min_dest_amount <= 0 {
            // Deterministic policy rejection: tombstone and acknowledge so the
            // packet is not retried forever (issue #1063).
            Self::tombstone_rejected(
                env,
                transport_src_eid,
                &fi.intent_hash,
                PerihelionError::InvalidAmount,
            );
            return Ok(());
        }
        // Reject deadlines that are unreasonably far in the future. This bounds
        // per-intent TTL to a realistic settlement window and prevents cheap
        // state-bloat attacks that pin MAX_TTL entries via far-future deadlines.
        let now = env.ledger().timestamp();
        if fi.deadline > now.saturating_add(MAX_DEADLINE_HORIZON) {
            Self::tombstone_rejected(
                env,
                transport_src_eid,
                &fi.intent_hash,
                PerihelionError::DeadlineTooFar,
            );
            return Ok(());
        }
        // Reject deadlines that are already (nearly) past (issue #1064). A fill
        // can never pass `validate_and_stage_fill` once
        // `now + MIN_DISPATCH_WINDOW > deadline`, so registering the intent would
        // only spend rent on a dead record and emit a `registered` event no
        // solver can act on. Tombstone it instead so a CancelIntent can be sent.
        if fi.deadline <= now.saturating_add(MIN_DISPATCH_WINDOW) {
            Self::tombstone_rejected(
                env,
                transport_src_eid,
                &fi.intent_hash,
                PerihelionError::IntentExpired,
            );
            return Ok(());
        }

        // Issue #15/#289: verify that a peer is configured for transport_src_eid BEFORE
        // registering the intent. If no peer exists for this eid, dispatch
        // (FillConfirmed / CancelIntent) will fail at settlement time with
        // UntrustedPeer, permanently stranding the intent. Rejecting here
        // surfaces the operator misconfiguration early and prevents stranding.
        //
        // Peer symmetry note: `DataKey::Peer(src_eid)` is the same entry used
        // by both inbound validation (lz_receive checks origin.sender against
        // Peer(origin.src_eid)) and outbound dispatch (dispatch looks up
        // Peer(rec.src_eid) to find the EVM escrow receiver). This is intentional
        // and documented in set_peer above.
        //
        // `transport_src_eid` is the only source eid in play: the eid of the chain
        // that sent this LayerZero message, authenticated by lz_receive against the
        // registered peer. It is the value dispatch uses at settlement time (stored
        // in rec.src_eid), so the peer check below validates exactly that value.
        if !env
            .storage()
            .instance()
            .has(&DataKey::Peer(transport_src_eid))
        {
            // Missing peer is a deterministic policy rejection: no retry of this
            // packet can succeed until an admin configures the peer, and the
            // intent would be permanently stranded (issue #1063). Tombstone it.
            Self::tombstone_rejected(
                env,
                transport_src_eid,
                &fi.intent_hash,
                PerihelionError::UntrustedPeer,
            );
            return Ok(());
        }

        // Check value caps before registering the intent. A breach latches the
        // breaker and acknowledges the message without registering it (#904).
        match Self::enforce_value_caps(env, &fi.dest_asset, fi.min_dest_amount) {
            Ok(true) => {}
            Ok(false) => {
                // #1062: a rejected intent must not be silently dropped. Write a
                // terminal `Cancelled` marker so a late FillInstruction cannot
                // re-register it, and emit an event carrying the intent hash so
                // monitoring can match the breach to the specific intent. The user
                // (or a keeper) then calls `cancel_rejected_intent` to push a
                // cross-chain CancelIntent and refund the EVM lock well before the
                // local timeout.
                env.storage()
                    .persistent()
                    .set(&DataKey::Cancelled(fi.intent_hash.clone()), &true);
                env.storage().persistent().extend_ttl(
                    &DataKey::Cancelled(fi.intent_hash.clone()),
                    Self::max_ttl(env) / 2,
                    Self::max_ttl(env),
                );
                Self::record_cancel_reason(env, &fi.intent_hash, CANCEL_REASON_INVALID as u32);
                Self::record_rejected_eid(env, &fi.intent_hash, transport_src_eid);
                env.events().publish(
                    (events::value_cap_rejected(env), fi.intent_hash.clone()),
                    (transport_src_eid, fi.min_dest_amount),
                );
                return Ok(());
            }
            Err(e) if Self::is_deterministic_policy_rejection(e) => {
                Self::tombstone_rejected(env, transport_src_eid, &fi.intent_hash, e);
                return Ok(());
            }
            Err(e) => return Err(e),
        }

        let rec = IntentRecord {
            intent_hash: fi.intent_hash.clone(),
            // The authenticated transport origin is the only source eid (#1051).
            src_eid: transport_src_eid,
            recipient: fi.recipient,
            dest_asset: fi.dest_asset,
            min_dest_amount: fi.min_dest_amount,
            deadline: fi.deadline,
            preferred_solver: fi.preferred_solver,
            // The reservation is bounded by the intent deadline. After this
            // window expires, another solver may fill; the source escrow's
            // confirmation grace period still protects the refund race.
            reservation_expires: if fi.reservation_window > 0 {
                env.ledger()
                    .timestamp()
                    .saturating_add(fi.reservation_window)
                    .min(fi.deadline)
            } else {
                fi.deadline
            },
            status: IntentStatus::Locked,
            solver: None,
            solver_evm: fi.locked_solver,
            fill_amount: 0,
            fill_ledger: 0,
            // Issue #1068: documented start event for solver-latency reputation.
            registered_ledger: env.ledger().sequence(),
        };
        env.storage().persistent().set(&key, &rec);
        let bump = Self::ttl_for_deadline(env, fi.deadline);
        env.storage().persistent().extend_ttl(&key, bump / 2, bump);

        env.events().publish(
            (events::registered(env), fi.intent_hash),
            (transport_src_eid, fi.deadline),
        );
        Ok(())
    }

    fn on_cancel_inbound(
        env: &Env,
        src_eid: u32,
        ci: CancelInstruction,
    ) -> Result<(), PerihelionError> {
        if Self::is_finalized(env, &ci.intent_hash) {
            // Emit cancel_ignored event to record the race: cancel arrived after intent was finalized.
            // This enables auditing and reconciliation to distinguish "never arrived" from "lost race".
            let observed = if env
                .storage()
                .persistent()
                .has(&DataKey::Cancelled(ci.intent_hash.clone()))
            {
                IntentStatus::Cancelled
            } else {
                IntentStatus::ConfirmationSent
            };
            env.events().publish(
                (events::cancel_ignored(env), ci.intent_hash.clone()),
                (observed as u32,),
            );
            return Ok(());
        }
        let key = DataKey::Intent(ci.intent_hash.clone());
        let Some(mut rec) = env
            .storage()
            .persistent()
            .get::<DataKey, IntentRecord>(&key)
        else {
            // Inbound delivery is unordered, so this cancel can overtake the
            // FillInstruction it refers to. Tombstone the intent as Cancelled so
            // the late registration in on_fill_instruction sees it as finalized
            // and is ignored. Without this marker the intent could still be filled
            // after the source chain had already cancelled it.
            env.storage()
                .persistent()
                .set(&DataKey::Cancelled(ci.intent_hash.clone()), &true);
            env.storage().persistent().extend_ttl(
                &DataKey::Cancelled(ci.intent_hash.clone()),
                Self::max_ttl(env) / 2,
                Self::max_ttl(env),
            );
            Self::record_cancel_reason(env, &ci.intent_hash, ci.reason);
            env.events().publish(
                (
                    events::cancelled_before_registration(env),
                    ci.intent_hash.clone(),
                ),
                (src_eid,),
            );
            return Ok(());
        };
        if rec.status == IntentStatus::Locked {
            rec.status = IntentStatus::Cancelled;
            env.storage().persistent().set(&key, &rec);
            env.storage()
                .persistent()
                .set(&DataKey::Cancelled(ci.intent_hash.clone()), &true);
            env.storage().persistent().extend_ttl(
                &DataKey::Cancelled(ci.intent_hash.clone()),
                Self::max_ttl(env) / 2,
                Self::max_ttl(env),
            );
            Self::record_cancel_reason(env, &ci.intent_hash, ci.reason);
            env.events().publish(
                (events::cancelled_inbound(env), ci.intent_hash.clone()),
                (rec.src_eid,),
            );
        } else {
            // Cancel arrived for an intent in a non-Locked state (Filled, ConfirmationSent).
            // Emit cancel_ignored event to record the race.
            env.events().publish(
                (events::cancel_ignored(env), ci.intent_hash.clone()),
                (rec.status as u32,),
            );
        }
        Ok(())
    }

    fn send_fill_confirmed(
        env: &Env,
        payer: &Address,
        rec: &IntentRecord,
        solver_evm: &BytesN<32>,
        lz_fee: i128,
    ) -> Result<i128, PerihelionError> {
        let message = encode_fill_confirmed(
            env,
            &rec.intent_hash,
            solver_evm,
            rec.fill_amount,
            rec.fill_ledger,
        );
        Self::dispatch(env, payer, rec.src_eid, message, lz_fee)
    }

    fn send_cancel(
        env: &Env,
        payer: &Address,
        rec: &IntentRecord,
        reason: u8,
        lz_fee: i128,
    ) -> Result<i128, PerihelionError> {
        let message = encode_cancel_intent(env, &rec.intent_hash, reason);
        Self::dispatch(env, payer, rec.src_eid, message, lz_fee)
    }

    /// Whether `e` is a deterministic policy rejection (issue #1063): a retry of
    /// the same packet can never succeed, so the message must be acknowledged
    /// with a terminal marker rather than left retryable. Transport and
    /// authentication errors (`UntrustedPeer` from a sender mismatch,
    /// `StaleNonce`, `MalformedPayload`) are NOT in this set and still revert.
    fn is_deterministic_policy_rejection(e: PerihelionError) -> bool {
        matches!(
            e,
            PerihelionError::ExceedsMaxIntentAmount
                | PerihelionError::DeadlineTooFar
                | PerihelionError::InvalidAmount
                | PerihelionError::UnsupportedDestAsset
                | PerihelionError::IntentExpired
        )
    }

    /// Record a terminal rejection for an inbound FillInstruction (issues #1063,
    /// #1064): write a `Cancelled` tombstone so a later registration is ignored
    /// and a CancelIntent can be dispatched, then emit
    /// `fill_instruction_rejected(hash, code)`. No `Intent` record is written.
    fn tombstone_rejected(env: &Env, src_eid: u32, intent_hash: &BytesN<32>, e: PerihelionError) {
        let marker = DataKey::Cancelled(intent_hash.clone());
        env.storage().persistent().set(&marker, &true);
        env.storage()
            .persistent()
            .extend_ttl(&marker, Self::max_ttl(env) / 2, Self::max_ttl(env));
        Self::record_rejected_eid(env, intent_hash, src_eid);
        env.events().publish(
            (events::fill_instruction_rejected(env), intent_hash.clone()),
            (src_eid, e as u32),
        );
    }

    /// Reject a raw-bytes FillInstruction whose dest asset could not be resolved
    /// (issue #1063). The nonce has not yet been consumed at this point, so it is
    /// consumed here before tombstoning, keeping the packet terminal.
    fn reject_fill_instruction(
        env: &Env,
        origin: &Origin,
        intent_hash: &BytesN<32>,
        e: PerihelionError,
    ) -> Result<(), PerihelionError> {
        Self::require_eid_not_paused(env, origin.src_eid)?;
        Self::accept_nonce(env, origin.src_eid, origin.nonce)?;
        Self::tombstone_rejected(env, origin.src_eid, intent_hash, e);
        Ok(())
    }

    /// The enforced executor options for outbound messages to `eid` (issue
    /// #1065): the admin override if set, otherwise a Type-3 blob encoding an
    /// executor `lzReceive` gas limit of `DEFAULT_LZ_RECEIVE_GAS`.
    fn enforced_options(env: &Env, eid: u32) -> Bytes {
        if let Some(opts) = env
            .storage()
            .instance()
            .get::<DataKey, Bytes>(&DataKey::EnforcedOptions(eid))
        {
            return opts;
        }
        Self::default_options(env)
    }

    /// Encode a LayerZero V2 Type-3 options blob with a single executor
    /// `lzReceive` option carrying `DEFAULT_LZ_RECEIVE_GAS`.
    ///
    /// Layout: `0x0003` (type 3) | `worker_id` (1 byte, 1 = executor) |
    /// `option_size` (u16 big-endian) | option bytes. The executor option is
    /// `option_type` (1 byte, 1 = lzReceive) | `gas` (u128 big-endian).
    fn default_options(env: &Env) -> Bytes {
        let mut buf = [0u8; 2 + 1 + 2 + 1 + 16];
        // Type 3.
        buf[0] = 0;
        buf[1] = 3;
        // Worker id: executor.
        buf[2] = 1;
        // Option size: 1 (type) + 16 (gas) = 17.
        buf[3] = 0;
        buf[4] = 17;
        // Option type: lzReceive.
        buf[5] = 1;
        // Gas limit, big-endian u128.
        let gas = DEFAULT_LZ_RECEIVE_GAS.to_be_bytes();
        let mut i = 0;
        while i < 16 {
            buf[6 + i] = gas[i];
            i += 1;
        }
        Bytes::from_slice(env, &buf)
    }

    /// PROPOSED Phase 3: Update solver reputation metrics after a successful fill.
    /// Called when a fill transitions to ConfirmationSent state.
    /// Updates fill_count, success_count, and EWMA latency (0.9 * old + 0.1 * new).
    ///
    /// `fill_latency_ledgers` is measured from a documented start event — the
    /// intent's registration ledger (`IntentRecord::registered_ledger`, set in
    /// `on_fill_instruction`) to the fill ledger (`IntentRecord::fill_ledger`,
    /// set in `deliver_intent`/`fill_intent`) — not from the just-set fill ledger
    /// (always 0) or the dispatch delay (issue #1068).
    ///
    /// The EWMA is seeded from the first sample using `fill_count` as the
    /// "has a sample" signal, so a legitimate zero-latency sample does not reset
    /// the average (the old `ewma_latency == 0` sentinel did).
    fn update_solver_reputation(
        env: &Env,
        solver: &Address,
        fill_latency_ledgers: u32,
    ) -> Result<(), PerihelionError> {
        let key = DataKey::SolverReputation(solver.clone());
        let mut rep: SolverReputationRecord =
            env.storage()
                .persistent()
                .get(&key)
                .unwrap_or(SolverReputationRecord {
                    fill_count: 0,
                    success_count: 0,
                    samples: 0,
                    ewma_latency: 0,
                });

        let latency_i128 = fill_latency_ledgers as i128;
        if rep.fill_count == 0 {
            // First sample: seed the EWMA directly.
            rep.ewma_latency = latency_i128;
        } else {
            let keep = (REPUTATION_EWMA_WEIGHT_DENOM - REPUTATION_EWMA_WEIGHT_NUM) as i128;
            rep.ewma_latency = (rep.ewma_latency * keep
                + latency_i128 * REPUTATION_EWMA_WEIGHT_NUM as i128)
                / REPUTATION_EWMA_WEIGHT_DENOM as i128;
        }

        rep.fill_count = rep.fill_count.saturating_add(1);
        rep.success_count = rep.success_count.saturating_add(1);

        env.storage().persistent().set(&key, &rep);
        Ok(())
    }

    fn dispatch(
        env: &Env,
        payer: &Address,
        dst_eid: u32,
        message: soroban_sdk::Bytes,
        lz_fee: i128,
    ) -> Result<i128, PerihelionError> {
        let receiver: BytesN<32> = env
            .storage()
            .instance()
            .get(&DataKey::Peer(dst_eid))
            .ok_or(PerihelionError::UntrustedPeer)?;
        let endpoint = Self::require_endpoint(env)?;
        let params = MessagingParams {
            dst_eid,
            receiver,
            message,
            options: Self::enforced_options(env, dst_eid),
            pay_in_lz_token: false,
        };
        // Pre-check: quote the required fee and reject early if underpaid.
        // This surfaces fee estimation failures as InsufficientLzFee rather
        // than an opaque revert from inside the endpoint, enabling solver
        // operators to distinguish underpayment from other dispatch errors.
        let client = EndpointClient::new(env, &endpoint);
        let required = client.quote(&params);
        if lz_fee < required {
            return Err(PerihelionError::InsufficientLzFee);
        }
        // Send exactly the quoted fee, treating the caller's `lz_fee` as a
        // maximum (issue #1066). This mirrors the EVM leg, which sends the
        // quoted amount and refunds any excess, so a safety buffer is not
        // charged on every dispatch. The actual fee is returned so callers can
        // include it in their events for reconciliation.
        client.send(&params, payer, &required);
        Ok(required)
    }

    /// Extend the instance entry's TTL to the documented policy (issue #912).
    /// Called from every state-changing entrypoint, not only the fill path, so an
    /// idle period in which only inbound registrations or cancellations happen
    /// cannot archive the instance and block the exit paths.
    fn bump_instance(env: &Env) {
        env.storage()
            .instance()
            .extend_ttl(INSTANCE_TTL_THRESHOLD, INSTANCE_TTL_EXTEND);
    }

    /// Persistent-entry TTL ceiling: the admin-configured `MaxTtl` (issue #340),
    /// or `MAX_TTL_DEFAULT` when unset. Every persistent extension targets this
    /// value, so `set_max_ttl` controls the archival policy it advertises (#911).
    fn max_ttl(env: &Env) -> u32 {
        env.storage()
            .instance()
            .get(&DataKey::MaxTtl)
            .unwrap_or(MAX_TTL_DEFAULT)
    }

    /// TTL bump target covering `deadline + GRACE`, clamped to the configured max TTL.
    ///
    /// Divides by `MIN_SECS_PER_LEDGER` (4 s) to over-provision the ledger
    /// count when actual close times are longer. This is the safe direction:
    /// a too-generous TTL wastes a small amount of rent but an under-estimate
    /// can archive the entry before the deadline passes.
    ///
    /// The division and `.min(max_ttl as u64)` clamp are performed in `u64`
    /// **before** the cast to `u32` (issue #30). A plain `as u32` on a `u64`
    /// value exceeding `u32::MAX` wraps modulo 2^32, producing a deceptively
    /// small TTL for a far-future deadline. By clamping first we guarantee the
    /// value is provably in `[0, max_ttl]` when narrowed.
    fn ttl_for_deadline(env: &Env, deadline: u64) -> u32 {
        let now = env.ledger().timestamp();
        let secs = deadline.saturating_sub(now);
        let ledgers_u64 = (secs / MIN_SECS_PER_LEDGER)
            .saturating_add(GRACE_LEDGERS as u64)
            .min(Self::max_ttl(env) as u64);
        // Safe: value is in [0, max_ttl] ⊆ [0, u32::MAX].
        ledgers_u64 as u32
    }
}
