// SPDX-License-Identifier: PROPRIETARY
pragma solidity 0.8.28;

/// @title IEscrow — Shared interface for Spot and Payroll escrows
/// @notice Defines the standardized event and state enum used by all
///         Cofferdam enterprise escrow contracts.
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

    // Amounts are in the escrow's token's base units (its `token()`; the
    // factory's creation event names it too), never a fixed-decimal dollar.
    event EscrowFunded(uint256 indexed escrowId, uint256 amount, address indexed funder);
    event EscrowReleased(uint256 indexed escrowId, uint256 amount, address indexed worker);
    event EscrowDisputed(uint256 indexed escrowId, address indexed disputer, bytes32 reason);
    event EscrowRefunded(uint256 indexed escrowId, uint256 amount, address indexed funder);
}
