// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/// @title MockWorkEscrowDouble
/// @notice SIMULATED STAGE-2 TEST DOUBLE FOR OT2 RECOVERY REHEARSALS ONLY.
///         NOT PRODUCTION `CofferdamWorkEscrow` ABI — do not pin these selectors
///         into production accounts, SDK clients, or paymaster policies.
contract MockWorkEscrowDouble {
    using SafeERC20 for IERC20;

    IERC20 public immutable TOKEN;
    address public immutable FUNDER;
    bytes32 public immutable TERMS_HASH;
    uint256 public immutable TOTAL;
    uint48 public immutable OFFER_DEADLINE;

    address public witness;
    address public worker;
    bool public accepted;
    bool public closed;
    uint256 public allocated;
    mapping(address => uint256) public credits;

    error OnlyFunder();
    error OnlyWitness();
    error OnlyWorker();
    error OnlyFunderBeforeDeadline();
    error OfferStillOpen(uint48 offerDeadline, uint48 nowTs);
    error OfferExpired(uint48 offerDeadline, uint48 nowTs);
    error AlreadyAccepted();
    error NotAccepted();
    error InvalidWorker();
    error InvalidWitness();
    error EmptyClearance();
    error ExceedsEscrowTotal();
    error NothingToRelease();

    event WitnessChanged(address indexed witness);
    event Offered(address indexed worker);
    event Accepted(address indexed worker, bytes32 clearanceDigest);
    event DeductedSimulated(uint256 amount, bytes32 evidenceHash);
    event WindowConfirmed(uint256 workerAmount, uint256 funderRefund);
    event TerminatedSimulated(bool forCause, bytes32 reasonHash);
    event Reclaimed(address indexed caller, address indexed funder, uint256 amount);
    event Released(address indexed payee, uint256 amount);

    constructor(IERC20 token_, address funder_, bytes32 termsHash_, uint256 total_, uint48 offerDeadline_) {
        TOKEN = token_;
        FUNDER = funder_;
        witness = funder_;
        TERMS_HASH = termsHash_;
        TOTAL = total_;
        OFFER_DEADLINE = offerDeadline_;
    }

    function setWitnessSimulated(address newWitness) external {
        if (msg.sender != FUNDER) revert OnlyFunder();
        if (newWitness == address(0)) revert InvalidWitness();
        witness = newWitness;
        emit WitnessChanged(newWitness);
    }

    function offer(address workerReceive) external {
        if (msg.sender != FUNDER) revert OnlyFunder();
        if (accepted || closed) revert AlreadyAccepted();
        if (block.timestamp > OFFER_DEADLINE) revert OfferExpired(OFFER_DEADLINE, uint48(block.timestamp));
        if (workerReceive == address(0) || workerReceive == FUNDER) revert InvalidWorker();
        worker = workerReceive;
        emit Offered(workerReceive);
    }

    function acceptSimulated(bytes calldata simulatedClearance) external {
        if (msg.sender != worker) revert OnlyWorker();
        if (accepted || closed) revert AlreadyAccepted();
        if (block.timestamp > OFFER_DEADLINE) revert OfferExpired(OFFER_DEADLINE, uint48(block.timestamp));
        if (simulatedClearance.length == 0) revert EmptyClearance();
        accepted = true;
        emit Accepted(worker, keccak256(simulatedClearance));
    }

    function deductSimulated(uint256 amount, bytes32 evidenceHash) external {
        if (msg.sender != witness) revert OnlyWitness();
        if (!accepted || closed) revert NotAccepted();
        if (allocated + amount > TOTAL) revert ExceedsEscrowTotal();
        emit DeductedSimulated(amount, evidenceHash);
    }

    function confirmWindowSimulated(uint256 workerAmount, uint256 funderRefund) external {
        if (msg.sender != witness) revert OnlyWitness();
        if (!accepted || closed) revert NotAccepted();
        uint256 delta = workerAmount + funderRefund;
        if (allocated + delta > TOTAL) revert ExceedsEscrowTotal();
        allocated += delta;
        if (workerAmount > 0) credits[worker] += workerAmount;
        if (funderRefund > 0) credits[FUNDER] += funderRefund;
        if (allocated == TOTAL) closed = true;
        emit WindowConfirmed(workerAmount, funderRefund);
    }

    function terminateSimulated(bool forCause, bytes32 reasonHash) external {
        if (msg.sender != FUNDER) revert OnlyFunder();
        if (!accepted || closed) revert NotAccepted();
        emit TerminatedSimulated(forCause, reasonHash);
    }

    /// @notice Assignment §4.4 reclaim authorization:
    ///         - At or before `OFFER_DEADLINE` (`block.timestamp <= OFFER_DEADLINE`):
    ///           * Before any offer (`worker == address(0)`): funder-only.
    ///           * With an open offer (`worker != address(0)`): refused (`OfferStillOpen`).
    ///         - Strictly after `OFFER_DEADLINE` (`block.timestamp > OFFER_DEADLINE`) without acceptance:
    ///           * Permissionless regardless of whether an offer was ever made (credits only `FUNDER`).
    function reclaimSimulated() external {
        if (accepted || closed) revert AlreadyAccepted();
        if (block.timestamp <= OFFER_DEADLINE) {
            if (worker == address(0)) {
                if (msg.sender != FUNDER) revert OnlyFunderBeforeDeadline();
            } else {
                revert OfferStillOpen(OFFER_DEADLINE, uint48(block.timestamp));
            }
        }
        closed = true;
        allocated = TOTAL;
        credits[FUNDER] += TOTAL;
        emit Reclaimed(msg.sender, FUNDER, TOTAL);
    }

    /// @notice Permissionless credit pull — intentionally emits NO ERC-5564 Announcement.
    function release(address payee) external {
        uint256 amount = credits[payee];
        if (amount == 0) revert NothingToRelease();
        credits[payee] = 0;
        TOKEN.safeTransfer(payee, amount);
        emit Released(payee, amount);
    }
}

/// @title MockWorkEscrowFactoryDouble
/// @notice SIMULATED STAGE-2 FACTORY TEST DOUBLE FOR OT2 RECOVERY REHEARSALS ONLY.
///         NOT PRODUCTION `CofferdamWorkEscrow` FACTORY ABI.
contract MockWorkEscrowFactoryDouble {
    using SafeERC20 for IERC20;

    IERC20 public immutable TOKEN;
    mapping(bytes32 => bool) public quoteUsed;

    error QuoteExpired(uint48 expiry, uint48 nowTs);
    error QuoteAlreadyUsed(bytes32 quoteNonce);
    error ShortFundingReceipt(uint256 expected, uint256 actual);
    error SimulatedCreationRevert();

    event WorkEscrowCreated(
        address indexed escrow,
        address indexed funder,
        bytes32 indexed termsHash,
        address token,
        uint256 total,
        uint48 offerDeadline
    );

    constructor(IERC20 token_) {
        TOKEN = token_;
    }

    function createAndFund(
        bytes32 termsHash,
        uint256 total,
        uint48 offerDeadline,
        uint48 quoteExpiry,
        bytes32 quoteNonce,
        bool forceRevert
    ) external returns (address escrow) {
        if (forceRevert) revert SimulatedCreationRevert();
        if (block.timestamp > quoteExpiry) revert QuoteExpired(quoteExpiry, uint48(block.timestamp));
        if (quoteUsed[quoteNonce]) revert QuoteAlreadyUsed(quoteNonce);
        quoteUsed[quoteNonce] = true;

        MockWorkEscrowDouble deployed = new MockWorkEscrowDouble(TOKEN, msg.sender, termsHash, total, offerDeadline);
        escrow = address(deployed);

        uint256 beforeBal = TOKEN.balanceOf(escrow);
        TOKEN.safeTransferFrom(msg.sender, escrow, total);
        uint256 received = TOKEN.balanceOf(escrow) - beforeBal;
        if (received < total) revert ShortFundingReceipt(total, received);

        emit WorkEscrowCreated(escrow, msg.sender, termsHash, address(TOKEN), total, offerDeadline);
    }
}
