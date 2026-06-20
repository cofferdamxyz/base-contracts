// SPDX-License-Identifier: PROPRIETARY
pragma solidity 0.8.28;

import {IEscrow} from "./IEscrow.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @title CofferdamSpotEscrow — temporary / gig work escrow
/// @notice For vacancy fills, contractors, and one-off assignments.
///         Worker is NOT an employee — identity via Self.xyz nullifier,
///         not Merkle org tree. Features check-in / check-out flow.
contract CofferdamSpotEscrow is IEscrow, ReentrancyGuard {
    // ── Policy ──────────────────────────────────────────────────────────
    struct SpotEscrowPolicy {
        address funder;          // company wallet (anyone can fund in open marketplace)
        bytes32 workerNullifier; // Self.xyz nullifier (not Merkle leaf)
        uint32  checkInTimeout;  // worker must check in within N seconds or escrow voids
        uint32  checkOutTimeout; // auto-release if worker doesn't check out (abandonment)
        uint32  disputeWindow;   // dispute window after check-out before release
        address witness;         // optional witness address (0 = no witness required)
    }

    // ── Storage ─────────────────────────────────────────────────────────
    IERC20 public immutable USDC;
    SpotEscrowPolicy public policy;
    EscrowState public state;
    uint256 public fundedAmount;
    uint256 public createdAt;
    uint256 public checkedInAt;
    uint256 public checkedOutAt;
    address public worker; // resolved from nullifier at check-in

    // ── Modifiers ───────────────────────────────────────────────────────
    modifier onlyState(EscrowState _state) {
        require(state == _state, "Wrong state");
        _;
    }

    modifier onlyFunder() {
        require(msg.sender == policy.funder, "Only funder");
        _;
    }

    // ── Constructor ─────────────────────────────────────────────────────
    constructor(address _usdc, SpotEscrowPolicy memory _policy) {
        USDC = IERC20(_usdc);
        policy = _policy;
        state = EscrowState.Created;
        createdAt = block.timestamp;
    }

    // ── Flow: funder.CREATE → worker.CHECK_IN → worker.CHECK_OUT → [witness.APPROVE] → RELEASE ──

    function fund(uint256 _amount) external onlyFunder onlyState(EscrowState.Created) nonReentrant {
        require(_amount > 0, "Amount must be > 0");
        fundedAmount = _amount;
        USDC.transferFrom(msg.sender, address(this), _amount);
        state = EscrowState.Funded;
        emit EscrowFunded(0, _amount, msg.sender);
        emit EscrowStateChanged(0, uint8(EscrowState.Created), uint8(EscrowState.Funded), msg.sender, uint64(block.timestamp), bytes32(0));
    }

    function checkIn(address _worker) external onlyState(EscrowState.Funded) {
        require(block.timestamp <= createdAt + policy.checkInTimeout, "Check-in timeout");
        worker = _worker;
        checkedInAt = block.timestamp;
        state = EscrowState.Active;
        emit EscrowStateChanged(0, uint8(EscrowState.Funded), uint8(EscrowState.Active), _worker, uint64(block.timestamp), bytes32(0));
    }

    function checkOut() external onlyState(EscrowState.Active) {
        require(msg.sender == worker, "Only worker");
        checkedOutAt = block.timestamp;
        state = EscrowState.Pending;
        emit EscrowStateChanged(0, uint8(EscrowState.Active), uint8(EscrowState.Pending), msg.sender, uint64(block.timestamp), bytes32(0));
    }

    function release() external onlyState(EscrowState.Pending) nonReentrant {
        uint256 elapsed = block.timestamp - checkedOutAt;
        require(elapsed >= policy.disputeWindow, "Dispute window active");

        if (policy.witness != address(0)) {
            // TODO: require witness approval
        }

        USDC.transfer(worker, fundedAmount);
        state = EscrowState.Released;
        emit EscrowReleased(0, fundedAmount, worker);
        emit EscrowStateChanged(0, uint8(EscrowState.Pending), uint8(EscrowState.Released), msg.sender, uint64(block.timestamp), bytes32(0));
    }

    function cancel() external onlyFunder onlyState(EscrowState.Created) {
        state = EscrowState.Cancelled;
        emit EscrowStateChanged(0, uint8(EscrowState.Created), uint8(EscrowState.Cancelled), msg.sender, uint64(block.timestamp), bytes32(0));
    }

    function refund() external onlyFunder onlyState(EscrowState.Funded) nonReentrant {
        USDC.transfer(policy.funder, fundedAmount);
        state = EscrowState.Refunded;
        emit EscrowRefunded(0, fundedAmount, policy.funder);
        emit EscrowStateChanged(0, uint8(EscrowState.Funded), uint8(EscrowState.Refunded), msg.sender, uint64(block.timestamp), bytes32(0));
    }
}
