// SPDX-License-Identifier: PROPRIETARY
pragma solidity 0.8.28;

/// @title IEscrow — Shared interface for Spot and Payroll escrows
/// @notice The state enum and the events every Cofferdam escrow emits
///         (`CofferdamSpotEscrow`, `CofferdamPayrollEscrow`). Each escrow is
///         its own contract, so `escrowId` is always 0: the escrow's address
///         is its identity (the event's emitter).
interface IEscrow {
    // ── States ──────────────────────────────────────────────────────────
    enum EscrowState {
        Created,    // 0 — escrow deployed, not yet funded
        Funded,     // 1 — funder has deposited the escrow's token
        Active,     // 2 — worker checked in (Spot only) / period active
        Pending,    // 3 — awaiting release condition (manager approval, delay)
        Released,   // 4 — token released to worker
        Disputed,   // 5 — dispute raised within disputeWindow
        Cancelled,  // 6 — funder cancelled before funding
        Refunded,   // 7 — funds returned to funder
        Void        // 8 — escrow voided (timeout, breach)
    }

    // ── Standardized event for all escrow transitions ───────────────────
    event EscrowStateChanged(
        uint256 indexed escrowId,
        uint8   fromState,
        uint8   toState,
        address indexed actor,
        uint64  timestamp,
        bytes32 proofHash
    );

    // Every event that moves an amount names the token it is in (workspace
    // decision 0100, question 7: the founder, 2026-11-26), and the amount is in
    // that token's base units, never a fixed-decimal dollar: an indexer reads
    // the token's `decimals()` (or the factory's `TokenAllowed`) to scale it.
    event EscrowFunded(uint256 indexed escrowId, address indexed token, uint256 amount, address indexed funder);
    event EscrowReleased(uint256 indexed escrowId, address indexed token, uint256 amount, address indexed worker);
    event EscrowDisputed(uint256 indexed escrowId, address indexed disputer, bytes32 reason);
    event EscrowRefunded(uint256 indexed escrowId, address indexed token, uint256 amount, address indexed funder);
}
