// SPDX-License-Identifier: PROPRIETARY
pragma solidity 0.8.28;

import {IEscrow} from "./IEscrow.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @title CofferdamPayrollEscrow — recurring calendar-based payroll escrow
/// @notice For existing employees transitioning from fiat to crypto settlement.
///         Worker IS an employee — identity via Merkle leaf membership in the
///         company's org tree. No check-in/check-out — pay period is calendar-based.
contract CofferdamPayrollEscrow is IEscrow, ReentrancyGuard {
    // ── Policy ──────────────────────────────────────────────────────────
    struct PayrollEscrowPolicy {
        bytes32 workerRole;      // Merkle leaf role hash (must be in org tree)
        uint48  payPeriodStart;  // unix seconds — period begins
        uint48  payPeriodEnd;    // unix seconds — period ends
        uint32  releaseDelay;    // seconds after payPeriodEnd before auto-release
        uint32  disputeWindow;   // dispute window after release
        bool    managerApproval; // company can require manager sign-off before release
    }

    // ── Storage ─────────────────────────────────────────────────────────
    IERC20 public immutable USDC;
    PayrollEscrowPolicy public policy;
    EscrowState public state;
    uint256 public fundedAmount;
    address public funder;
    address public worker; // resolved from Merkle proof at claim
    bool public managerApproved;
    bool public disputed;

    // ── Merkle verification ─────────────────────────────────────────────
    bytes32 public companyOrgRoot; // from CofferdamCorporateRegistry

    // ── Modifiers ───────────────────────────────────────────────────────
    modifier onlyState(EscrowState _state) {
        require(state == _state, "Wrong state");
        _;
    }

    // ── Constructor ─────────────────────────────────────────────────────
    constructor(
        address _usdc,
        address _funder,
        bytes32 _companyOrgRoot,
        PayrollEscrowPolicy memory _policy
    ) {
        USDC = IERC20(_usdc);
        funder = _funder;
        companyOrgRoot = _companyOrgRoot;
        policy = _policy;
        state = EscrowState.Created;
    }

    // ── Flow: finance.FUND → [manager.APPROVE] → auto.RELEASE_AFTER(payPeriodEnd + releaseDelay) ──

    function fund(uint256 _amount) external onlyState(EscrowState.Created) nonReentrant {
        require(msg.sender == funder, "Only funder");
        require(_amount > 0, "Amount must be > 0");
        fundedAmount = _amount;
        USDC.transferFrom(msg.sender, address(this), _amount);
        state = EscrowState.Funded;
        emit EscrowFunded(0, _amount, msg.sender);
        emit EscrowStateChanged(0, uint8(EscrowState.Created), uint8(EscrowState.Funded), msg.sender, uint64(block.timestamp), bytes32(0));
    }

    function managerApprove() external onlyState(EscrowState.Funded) {
        // TODO: verify msg.sender is the manager for this worker's role via Merkle proof
        managerApproved = true;
        state = EscrowState.Pending;
        emit EscrowStateChanged(0, uint8(EscrowState.Funded), uint8(EscrowState.Pending), msg.sender, uint64(block.timestamp), bytes32(0));
    }

    function claim(
        address _worker,
        bytes32[] calldata _merkleProof
    ) external onlyState(EscrowState.Pending) nonReentrant {
        // Verify pay period has ended + release delay passed
        require(block.timestamp >= policy.payPeriodEnd + policy.releaseDelay, "Release not yet");

        // Verify manager approval if required
        if (policy.managerApproval) {
            require(managerApproved, "Manager approval required");
        }

        // Verify Merkle membership: worker is in the company org tree
        bytes32 leaf = keccak256(abi.encode(_worker, policy.workerRole));
        require(_verifyMerkleProof(leaf, _merkleProof), "Not in org tree");

        worker = _worker;
        USDC.transfer(_worker, fundedAmount);
        state = EscrowState.Released;
        emit EscrowReleased(0, fundedAmount, _worker);
        emit EscrowStateChanged(0, uint8(EscrowState.Pending), uint8(EscrowState.Released), _worker, uint64(block.timestamp), bytes32(0));
    }

    function dispute(bytes32 _reason) external onlyState(EscrowState.Pending) {
        require(block.timestamp < policy.payPeriodEnd + policy.releaseDelay + policy.disputeWindow, "Dispute window passed");
        disputed = true;
        state = EscrowState.Disputed;
        emit EscrowDisputed(0, msg.sender, _reason);
        emit EscrowStateChanged(0, uint8(EscrowState.Pending), uint8(EscrowState.Disputed), msg.sender, uint64(block.timestamp), _reason);
    }

    function refund() external onlyState(EscrowState.Disputed) nonReentrant {
        // TODO: only arbitration multisig or funder after dispute resolution
        USDC.transfer(funder, fundedAmount);
        state = EscrowState.Refunded;
        emit EscrowRefunded(0, fundedAmount, funder);
        emit EscrowStateChanged(0, uint8(EscrowState.Disputed), uint8(EscrowState.Refunded), msg.sender, uint64(block.timestamp), bytes32(0));
    }

    // ── Internal ────────────────────────────────────────────────────────
    function _verifyMerkleProof(bytes32 _leaf, bytes32[] calldata _proof) internal view returns (bool) {
        bytes32 computed = _leaf;
        for (uint256 i = 0; i < _proof.length; i++) {
            computed = computed < _proof[i]
                ? keccak256(abi.encodePacked(computed, _proof[i]))
                : keccak256(abi.encodePacked(_proof[i], computed));
        }
        return computed == companyOrgRoot;
    }
}
