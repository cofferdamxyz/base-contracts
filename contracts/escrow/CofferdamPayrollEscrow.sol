// SPDX-License-Identifier: PROPRIETARY
pragma solidity 0.8.28;

import {IEscrow} from "./IEscrow.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @title CofferdamPayrollEscrow — one calendar pay period for one employee
/// @notice For existing employees transitioning from fiat to crypto settlement.
///         The policy names the worker. The company's org tree (one Merkle root
///         per company; leaves `keccak256(abi.encode(account, roleHash))`)
///         proves that the worker holds `workerRole` and that an approver holds
///         `managerRole`. No check-in/check-out — the period is calendar-based.
///
///         Flow: funder `fund` → [a manager `managerApprove(proof)`] → anyone
///         `claim(proof)` once `payPeriodEnd + releaseDelay` has passed, paying
///         the worker named in the policy and nobody else. The funder or the
///         worker may `dispute` while the window is open; only the funder may
///         `refund` a disputed period.
///
///         Currency: one ERC-20, `token`, fixed at creation from the
///         EscrowFactory's allowlist (workspace decision 0100, question 7);
///         `fundedAmount` is in its base units, whatever its decimals.
///
///         Not here yet (workspace docs/architecture/contracts.md): a neutral
///         arbiter for payroll disputes, and a leaf that survives the worker's
///         account migration (decision 0025) — the leaf keys the account address.
contract CofferdamPayrollEscrow is IEscrow, ReentrancyGuard {
    // ── Policy ────────────────────────────────────────────
    struct PayrollEscrowPolicy {
        address worker;          // the employee paid this period; fixed at creation, never chosen at claim
        bytes32 workerRole;      // the worker's org-tree role hash
        bytes32 managerRole;     // org-tree role hash whose holders may approve (required when managerApproval)
        uint48  payPeriodStart;  // unix seconds — period begins
        uint48  payPeriodEnd;    // unix seconds — period ends
        uint32  releaseDelay;    // seconds after payPeriodEnd before release
        uint32  disputeWindow;   // seconds after release time during which a dispute may still be raised
        bool    managerApproval; // company requires a manager's sign-off before release
    }

    // ── Storage ───────────────────────────────────────────
    using SafeERC20 for IERC20;

    /// @notice The one ERC-20 this escrow holds and pays out, fixed at creation.
    IERC20 public immutable token;
    PayrollEscrowPolicy public policy;
    EscrowState public state;
    uint256 public fundedAmount;
    address public funder;
    address public approvedBy; // the manager whose proof approved this period
    bool public managerApproved;
    bool public disputed;

    // ── Merkle verification ───────────────────────────────
    bytes32 public companyOrgRoot; // from CofferdamCorporateRegistry, fixed at construction

    // ── Modifiers ─────────────────────────────────────────
    modifier onlyState(EscrowState _state) {
        require(state == _state, "Wrong state");
        _;
    }

    modifier onlyFunder() {
        require(msg.sender == funder, "Only funder");
        _;
    }

    // ── Constructor ───────────────────────────────────────
    constructor(
        address _token,
        address _funder,
        bytes32 _companyOrgRoot,
        PayrollEscrowPolicy memory _policy
    ) {
        require(_token != address(0), "Token required");
        require(_funder != address(0), "Funder cannot be zero");
        require(_companyOrgRoot != bytes32(0), "Org root required");
        require(_policy.worker != address(0), "Worker cannot be zero");
        require(_policy.worker != _funder, "Worker cannot be funder");
        require(_policy.payPeriodEnd >= _policy.payPeriodStart, "Period ends before it starts");
        require(!_policy.managerApproval || _policy.managerRole != bytes32(0), "Manager role required");
        token = IERC20(_token);
        funder = _funder;
        companyOrgRoot = _companyOrgRoot;
        policy = _policy;
        state = EscrowState.Created;
    }

    // ── Flow: finance.FUND → [manager.APPROVE] → claim after payPeriodEnd + releaseDelay ──

    function fund(uint256 _amount) external onlyFunder onlyState(EscrowState.Created) nonReentrant {
        require(_amount > 0, "Amount must be > 0");
        fundedAmount = _amount;
        uint256 held = token.balanceOf(address(this));
        token.safeTransferFrom(msg.sender, address(this), _amount);
        require(token.balanceOf(address(this)) - held == _amount, "Token took a fee");
        state = EscrowState.Funded;
        emit EscrowFunded(0, address(token), _amount, msg.sender);
        emit EscrowStateChanged(0, uint8(EscrowState.Created), uint8(EscrowState.Funded), msg.sender, uint64(block.timestamp), bytes32(0));
    }

    /// @notice A holder of `managerRole` approves the period with the proof of
    ///         their own leaf. The worker may not approve their own pay, even
    ///         when they also hold the manager role.
    function managerApprove(bytes32[] calldata _managerProof) external onlyState(EscrowState.Funded) {
        require(policy.managerApproval, "No manager approval in policy");
        require(msg.sender != policy.worker, "Worker cannot approve own pay");
        require(_inOrgTree(msg.sender, policy.managerRole, _managerProof), "Not a manager in org tree");
        managerApproved = true;
        approvedBy = msg.sender;
        state = EscrowState.Pending;
        emit EscrowStateChanged(0, uint8(EscrowState.Funded), uint8(EscrowState.Pending), msg.sender, uint64(block.timestamp), bytes32(0));
    }

    /// @notice Release the period to the worker named in the policy once the
    ///         period and the release delay have passed (and a manager approved,
    ///         when the policy requires it). Permissionless: the proof is the
    ///         worker's own leaf, so funds can only ever reach that worker.
    function claim(bytes32[] calldata _workerProof) external nonReentrant {
        if (policy.managerApproval) {
            require(state == EscrowState.Pending && managerApproved, "Manager approval required");
        } else {
            require(state == EscrowState.Funded, "Wrong state");
        }
        require(block.timestamp >= _releaseAt(), "Release not yet");
        require(_inOrgTree(policy.worker, policy.workerRole, _workerProof), "Not in org tree");

        EscrowState prev = state;
        state = EscrowState.Released;
        token.safeTransfer(policy.worker, fundedAmount);
        emit EscrowReleased(0, address(token), fundedAmount, policy.worker);
        emit EscrowStateChanged(0, uint8(prev), uint8(EscrowState.Released), policy.worker, uint64(block.timestamp), bytes32(0));
    }

    /// @notice The funder or the worker escalates while the dispute window is
    ///         open, from a funded or an approved period.
    function dispute(bytes32 _reason) external {
        require(state == EscrowState.Funded || state == EscrowState.Pending, "Wrong state");
        require(msg.sender == funder || msg.sender == policy.worker, "Not a party");
        require(block.timestamp < _releaseAt() + policy.disputeWindow, "Dispute window passed");
        EscrowState prev = state;
        disputed = true;
        state = EscrowState.Disputed;
        emit EscrowDisputed(0, msg.sender, _reason);
        emit EscrowStateChanged(0, uint8(prev), uint8(EscrowState.Disputed), msg.sender, uint64(block.timestamp), _reason);
    }

    /// @notice The funder takes a disputed period back. A neutral resolution
    ///         path for payroll disputes is not designed yet.
    function refund() external onlyFunder onlyState(EscrowState.Disputed) nonReentrant {
        token.safeTransfer(funder, fundedAmount);
        state = EscrowState.Refunded;
        emit EscrowRefunded(0, address(token), fundedAmount, funder);
        emit EscrowStateChanged(0, uint8(EscrowState.Disputed), uint8(EscrowState.Refunded), msg.sender, uint64(block.timestamp), bytes32(0));
    }

    // ── Reads ─────────────────────────────────────────────

    /// @notice When the period becomes claimable.
    function releaseAt() external view returns (uint256) {
        return _releaseAt();
    }

    // ── Internal ──────────────────────────────────────────

    function _releaseAt() internal view returns (uint256) {
        return uint256(policy.payPeriodEnd) + policy.releaseDelay;
    }

    /// @dev `keccak256(abi.encode(account, role))` is a leaf of the org tree
    ///      whose root this escrow pinned at construction. Sorted-pair hashing,
    ///      as `cli/enterprise/lib/merkle.ts` builds it.
    function _inOrgTree(address _account, bytes32 _role, bytes32[] calldata _proof) internal view returns (bool) {
        bytes32 computed = keccak256(abi.encode(_account, _role));
        for (uint256 i = 0; i < _proof.length; i++) {
            computed = computed < _proof[i]
                ? keccak256(abi.encodePacked(computed, _proof[i]))
                : keccak256(abi.encodePacked(_proof[i], computed));
        }
        return computed == companyOrgRoot;
    }
}
