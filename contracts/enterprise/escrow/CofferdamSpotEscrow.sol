// SPDX-License-Identifier: PROPRIETARY
pragma solidity 0.8.28;

import {IEscrow} from "./IEscrow.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @title CofferdamSpotEscrow — temporary / gig work escrow
/// @notice For vacancy fills, contractors, and one-off assignments.
///         The worker is NOT an employee and is in no org tree: the recruiter
///         awards an address, and whether that worker may be hired (a bound
///         passport, KYC) is checked off-chain before the award (workspace
///         docs/architecture/contracts.md; an on-chain clearance at award is
///         planned, decisions 0083 and 0103). Features witness-gated check-in /
///         check-out.
///
/// Roles:
///   - Funder    (Finance): funds the escrow; cancels/refunds before check-in
///   - Recruiter (HR):      awards the worker, assigns/replaces the witness
///   - Witness   (Supervisor): attests worker check-in + check-out
///   - Worker:              receives the escrow's token on witness check-out
///   - Arbiter   (neutral): resolves disputes (mediator / platform multisig)
///
/// Roles may overlap where a vertical requires it. B2B keeps Finance, HR and
/// the on-site supervisor separate. In the consumer shape one hirer is funder,
/// recruiter and witness at once — there is no third party to appoint — which
/// sets `selfWitnessed` and is the only case where the funder may (re)take the
/// witness seat via setWitness. The arbiter is always disjoint from all of
/// them; only a neutral party can resolve a dispute.
///
/// Flow: fund → awardWorker → setWitness (if needed) → checkIn(worker) → checkOut()
///       Funds are locked first; the worker is awarded immediately after (in
///       real life these happen almost simultaneously). Checkout auto-releases
///       the token to the worker.
///
/// Currency: each escrow holds one ERC-20, `token`, fixed at construction and
/// immutable (workspace decision 0100, question 7, ruled 2026-11-26). The
/// EscrowFactory creates escrows only in tokens on its owner's allowlist
/// (USDC, BRS). Every amount here (`policy.amount`, `fund`, the kill fee, a
/// dispute split) is in the token's own base units, so the escrow reads no
/// decimals: 1 USDC is 1e6, 1 BRS on Base 1e6, 1 pBRL on Base Sepolia 1e18.
/// Because the token is an immutable, it is part of the runtime code: the
/// code hash differs per token (decision 0016's code-hash grants).
///
/// Exit paths (worker-protective by design — the witness is company-appointed,
/// so timeout/inaction risk must NOT let the company starve a worker who showed
/// up; see real-world analogs Instawork/Indeed Flex cancellation pay + Upwork
/// escrow arbitration):
///   - refund()                  Funder cancels a FUNDED escrow before the
///                               check-in window closes. Awarded worker is paid
///                               a kill fee (killFeeBps) for declining other
///                               offers; remainder returns to funder.
///   - reclaimNoShow()           Worker never checked in by the deadline →
///                               funder reclaims the FULL amount, no kill fee.
///   - claimAfterCheckoutTimeout() Worker checked in but the company witness
///                               never checked them out → funds release to the
///                               WORKER (inaction risk sits with the company).
///   - raiseDispute()/resolveDispute() Either party escalates to the neutral
///                               arbiter, who splits the funds.
///   - claimAfterDisputeTimeout() Arbiter never resolved within disputeWindow →
///                               worker can claim (arbiter-silence risk on system).
///
/// The recruiter can replace the witness mid-job (e.g. supervisor rotation, a
/// supervisor who leaves while the worker is still on site). Authority moves
/// immediately: the incoming witness can check out a worker the outgoing one
/// checked in, and no deadline is disturbed by the swap. Every assignment is
/// tracked in witnessHistory for audit.
contract CofferdamSpotEscrow is IEscrow, ReentrancyGuard {
    // ── Policy ──────────────────────────────────────────────────────────
    struct SpotEscrowPolicy {
        address funder;          // company wallet (Finance)
        address recruiter;       // HR — can assign/replace witness
        bytes32 workerNullifier; // unchecked: stored and emitted, never read. Pass zero: a nullifier here would be published beside the job (decision 0059); the field leaves with the clearance build
        uint32  checkInTimeout;  // worker must check in within N seconds
        uint32  checkOutTimeout; // worker can claim after N seconds if no checkout
        address witness;         // on-site supervisor (always required)
        address arbiter;         // neutral dispute resolver (always required)
        uint16  killFeeBps;      // funder cancellation fee paid to worker (bps); 500-2500 (5%-25%), 1000 (10%) recommended default
        uint256 amount;          // agreed pay; if non-zero, fund() must deposit exactly this (0 = unspecified)
        bytes32 termsHash;       // hash/pointer to the off-chain terms the worker accepted (0 = none)
        uint64  jobStartTime;    // scheduled start; check-in window keys off this (0 = effective at creation)
        uint32  disputeWindow;   // arbiter must resolve within N seconds; after that the worker can claim (0 = no deadline)
    }

    uint16 internal constant MAX_BPS = 10_000;
    // Kill fee is bounded so an offer can never be predatory (too low to deter
    // late cancellation) or punitive (too high to be a fair decline-fee). The
    // band 5%-25% lets companies compete on worker protection; see
    // SPOT_ESCROW_RULES.md for the fair-amount rationale.
    uint16 internal constant MIN_KILL_FEE_BPS = 500;   // 5%  floor
    uint16 internal constant MAX_KILL_FEE_BPS = 2_500; // 25% ceiling

    // ── Storage ─────────────────────────────────────────────────────────
    using SafeERC20 for IERC20;

    /// @notice The one ERC-20 this escrow holds and pays out, fixed at creation.
    IERC20 public immutable token;
    /// @notice True when the escrow was created with funder == witness, i.e. the
    ///         party paying is also the party attesting. This is the consumer
    ///         shape (a hirer engaging one worker directly, with no separate
    ///         on-site supervisor to appoint). Derived at construction, never
    ///         settable afterwards, so it records the shape the escrow was
    ///         agreed in rather than granting any new authority later.
    bool public immutable selfWitnessed;
    SpotEscrowPolicy public policy;
    EscrowState public state;
    uint256 public fundedAmount;
    uint256 public createdAt;
    uint256 public checkedInAt;
    uint256 public checkedOutAt;
    address public worker; // the awarded worker, set when the witness checks them in
    address public awardedWorker; // set by recruiter when worker is selected
    bytes32 public disputeReason; // reason hash from raiseDispute
    uint256 public disputedAt;    // timestamp the dispute was raised (for disputeWindow)

    struct WitnessRecord {
        address witness;
        address assignedBy;
        uint64  timestamp;
    }
    WitnessRecord[] public witnessHistory;

    // ── Events ──────────────────────────────────────────────────────────
    event WitnessAssigned(address indexed witness, address indexed assignedBy);
    event WitnessReplaced(address indexed oldWitness, address indexed newWitness, address indexed replacedBy);
    event WorkerAwarded(address indexed worker, address indexed awardedBy);
    event KillFeePaid(address indexed worker, address indexed token, uint256 amount, address indexed funder);
    event DisputeResolved(address indexed worker, address token, uint256 workerAmount, address indexed funder, uint256 funderAmount, address indexed arbiter);

    // ── Modifiers ───────────────────────────────────────────────────────
    modifier onlyState(EscrowState _state) {
        require(state == _state, "Wrong state");
        _;
    }

    modifier onlyFunder() {
        require(msg.sender == policy.funder, "Only funder");
        _;
    }

    modifier onlyRecruiter() {
        require(msg.sender == policy.recruiter, "Only recruiter");
        _;
    }

    modifier onlyWitness() {
        require(msg.sender == policy.witness, "Only witness");
        _;
    }

    modifier onlyArbiter() {
        require(msg.sender == policy.arbiter, "Only arbiter");
        _;
    }

    // ── Constructor ─────────────────────────────────────────────────────
    constructor(address _token, SpotEscrowPolicy memory _policy) {
        require(_token != address(0), "Token required");
        require(_policy.witness != address(0), "Witness required");
        require(_policy.recruiter != address(0), "Recruiter required");
        require(_policy.arbiter != address(0), "Arbiter required");
        // The arbiter holds unilateral 0-100% power over the funds via
        // resolveDispute, so it must not be an interested party. Without these
        // an escrow can be created where the "neutral" resolver is the company
        // that funded it, free to award itself the full amount. Note the
        // arbiter may be a contract — this is what lets policy.arbiter point at
        // a future protocol arbitration pool rather than a single operator.
        require(_policy.arbiter != _policy.funder, "Arbiter cannot be funder");
        require(_policy.arbiter != _policy.recruiter, "Arbiter cannot be recruiter");
        require(_policy.arbiter != _policy.witness, "Arbiter cannot be witness");
        selfWitnessed = _policy.funder == _policy.witness;
        require(
            _policy.killFeeBps >= MIN_KILL_FEE_BPS && _policy.killFeeBps <= MAX_KILL_FEE_BPS,
            "killFeeBps out of range [500,2500]"
        );
        token = IERC20(_token);
        policy = _policy;
        state = EscrowState.Created;
        createdAt = block.timestamp;
        witnessHistory.push(WitnessRecord({
            witness: _policy.witness,
            assignedBy: _policy.recruiter,
            timestamp: uint64(block.timestamp)
        }));
        emit WitnessAssigned(_policy.witness, _policy.recruiter);
    }

    /// @dev Check-in deadline. Keyed off jobStartTime when set, else creation.
    function _checkInDeadline() internal view returns (uint256) {
        uint256 start = policy.jobStartTime == 0 ? createdAt : uint256(policy.jobStartTime);
        return start + policy.checkInTimeout;
    }

    // ── Flow: fund → awardWorker → setWitness? → checkIn(worker) → checkOut() [auto-release] ──

    /// @notice Recruiter awards a worker after candidate review. Must be called
    ///         AFTER fund() (escrow Funded) and before check-in. Worker cannot
    ///         be changed after award. The worker is never the arbiter: an
    ///         awarded arbiter could raise a dispute as the worker and then
    ///         resolve it to itself, which the arbiter's neutrality forbids.
    function awardWorker(address _worker) external onlyRecruiter onlyState(EscrowState.Funded) {
        require(_worker != address(0), "Worker cannot be zero");
        require(_worker != policy.funder, "Worker cannot be funder");
        require(_worker != policy.recruiter, "Worker cannot be recruiter");
        require(_worker != policy.witness, "Worker cannot be witness");
        require(_worker != policy.arbiter, "Worker cannot be arbiter");
        require(awardedWorker == address(0), "Worker already awarded");
        awardedWorker = _worker;
        emit WorkerAwarded(_worker, msg.sender);
    }

    /// @notice Funder deposits the token. Called first; the worker is awarded
    ///         right after funding (see awardWorker). Check-in requires an
    ///         awarded worker, so funds can never activate without a selected
    ///         worker. The escrow must receive exactly `_amount`: a token that
    ///         takes a fee on transfer would leave every payout short, so it is
    ///         refused here even if it reached the factory's allowlist.
    function fund(uint256 _amount) external onlyFunder onlyState(EscrowState.Created) nonReentrant {
        require(_amount > 0, "Amount must be > 0");
        require(policy.amount == 0 || _amount == policy.amount, "Amount != agreed");
        fundedAmount = _amount;
        uint256 held = token.balanceOf(address(this));
        token.safeTransferFrom(msg.sender, address(this), _amount);
        require(token.balanceOf(address(this)) - held == _amount, "Token took a fee");
        state = EscrowState.Funded;
        emit EscrowFunded(0, address(token), _amount, msg.sender);
        emit EscrowStateChanged(0, uint8(EscrowState.Created), uint8(EscrowState.Funded), msg.sender, uint64(block.timestamp), bytes32(0));
    }

    /// @notice Recruiter assigns or replaces the witness.
    ///         Allowed in Created, Funded, or Active state so a supervisor can
    ///         be rotated mid-job. Blocked once the escrow is settled (a late
    ///         witnessHistory entry would falsify the audit trail) and while a
    ///         dispute is open (raiseDispute treats the witness as a party, so
    ///         swapping mid-dispute would silently change who has standing).
    function setWitness(address _newWitness) external onlyRecruiter {
        require(
            state == EscrowState.Created ||
            state == EscrowState.Funded ||
            state == EscrowState.Active,
            "Wrong state"
        );
        require(_newWitness != address(0), "Witness cannot be zero");
        require(_newWitness != policy.witness, "Witness unchanged");
        // In a B2B escrow the funder may never take over attestation mid-job:
        // Finance holding the money must not also certify the work. A consumer
        // escrow is the opposite case — it was created with the hirer as its
        // own witness, so blocking the funder here would let them hand duty to
        // a stand-in and then be permanently locked out of their own job.
        require(
            selfWitnessed || _newWitness != policy.funder,
            "Witness cannot be funder"
        );
        require(_newWitness != policy.arbiter, "Witness cannot be arbiter");
        // `worker` is only populated at check-in; before that the selected
        // worker sits in `awardedWorker`. Both must be excluded — guarding only
        // `worker` lets the awarded worker be installed as their own witness,
        // then self-attest check-in and check-out to drain the escrow.
        require(
            _newWitness != awardedWorker && _newWitness != worker,
            "Witness cannot be worker"
        );

        address old = policy.witness;
        policy.witness = _newWitness;
        witnessHistory.push(WitnessRecord({
            witness: _newWitness,
            assignedBy: msg.sender,
            timestamp: uint64(block.timestamp)
        }));

        if (old == address(0)) {
            emit WitnessAssigned(_newWitness, msg.sender);
        } else {
            emit WitnessReplaced(old, _newWitness, msg.sender);
        }
    }

    function checkIn(address _worker) external onlyWitness onlyState(EscrowState.Funded) {
        require(block.timestamp <= _checkInDeadline(), "Check-in timeout");
        require(_worker == awardedWorker, "Worker not awarded");
        worker = _worker;
        checkedInAt = block.timestamp;
        state = EscrowState.Active;
        emit EscrowStateChanged(0, uint8(EscrowState.Funded), uint8(EscrowState.Active), _worker, uint64(block.timestamp), bytes32(0));
    }

    /// @notice Witness checks out the worker. Auto-releases the token to the worker.
    function checkOut() external onlyWitness onlyState(EscrowState.Active) nonReentrant {
        checkedOutAt = block.timestamp;
        token.safeTransfer(worker, fundedAmount);
        state = EscrowState.Released;
        emit EscrowReleased(0, address(token), fundedAmount, worker);
        emit EscrowStateChanged(0, uint8(EscrowState.Active), uint8(EscrowState.Released), msg.sender, uint64(block.timestamp), bytes32(0));
    }

    function cancel() external onlyFunder onlyState(EscrowState.Created) {
        state = EscrowState.Cancelled;
        emit EscrowStateChanged(0, uint8(EscrowState.Created), uint8(EscrowState.Cancelled), msg.sender, uint64(block.timestamp), bytes32(0));
    }

    /// @notice Funder cancels a funded escrow BEFORE the worker checks in,
    ///         within the check-in window. The awarded worker turned down other
    ///         offers, so they are paid a kill fee (killFeeBps of the funded
    ///         amount); the remainder returns to the funder. After the check-in
    ///         window lapses use reclaimNoShow() instead.
    function refund() external onlyFunder onlyState(EscrowState.Funded) nonReentrant {
        require(block.timestamp <= _checkInDeadline(), "Check-in window closed; use reclaimNoShow");
        // The kill fee compensates an awarded worker who turned down other
        // offers. With nobody awarded nothing is owed, and a fee nobody could
        // receive would otherwise stay in the contract for good.
        uint256 killFee = awardedWorker != address(0) ? (fundedAmount * policy.killFeeBps) / MAX_BPS : 0;
        if (killFee > 0) {
            token.safeTransfer(awardedWorker, killFee);
            emit KillFeePaid(awardedWorker, address(token), killFee, policy.funder);
        }
        uint256 funderAmount = fundedAmount - killFee;
        if (funderAmount > 0) {
            token.safeTransfer(policy.funder, funderAmount);
        }
        state = EscrowState.Refunded;
        emit EscrowRefunded(0, address(token), funderAmount, policy.funder);
        emit EscrowStateChanged(0, uint8(EscrowState.Funded), uint8(EscrowState.Refunded), msg.sender, uint64(block.timestamp), bytes32(0));
    }

    /// @notice Funder reclaims the FULL amount when the worker never checked in
    ///         by the deadline (no-show). No kill fee is owed — the worker
    ///         failed to show, mirroring staffing-platform no-show policy.
    function reclaimNoShow() external onlyFunder onlyState(EscrowState.Funded) nonReentrant {
        require(block.timestamp > _checkInDeadline(), "Check-in window still open");
        token.safeTransfer(policy.funder, fundedAmount);
        state = EscrowState.Void;
        emit EscrowRefunded(0, address(token), fundedAmount, policy.funder);
        emit EscrowStateChanged(0, uint8(EscrowState.Funded), uint8(EscrowState.Void), msg.sender, uint64(block.timestamp), bytes32(0));
    }

    /// @notice Worker checked in but the (company-appointed) witness never
    ///         checked them out within checkOutTimeout. Anyone may trigger the
    ///         release — funds can only go to the predetermined worker. This
    ///         puts the checkout-inaction risk on the company that controls the
    ///         witness, NOT the worker who showed up and did the job.
    function claimAfterCheckoutTimeout() external onlyState(EscrowState.Active) nonReentrant {
        require(block.timestamp > checkedInAt + policy.checkOutTimeout, "Checkout timeout not reached");
        checkedOutAt = block.timestamp;
        token.safeTransfer(worker, fundedAmount);
        state = EscrowState.Released;
        emit EscrowReleased(0, address(token), fundedAmount, worker);
        emit EscrowStateChanged(0, uint8(EscrowState.Active), uint8(EscrowState.Released), worker, uint64(block.timestamp), bytes32(0));
    }

    /// @notice Either party (funder, awarded worker, or witness) escalates to
    ///         the neutral arbiter. Allowed once a worker is awarded and before
    ///         release: before an award there is no worker party, the funder
    ///         has refund() and reclaimNoShow(), and a dispute could only
    ///         freeze the funds (the timeout path would have nobody to pay).
    function raiseDispute(bytes32 _reason) external {
        require(state == EscrowState.Funded || state == EscrowState.Active, "Wrong state");
        require(awardedWorker != address(0), "No worker awarded");
        require(
            msg.sender == policy.funder ||
            msg.sender == awardedWorker ||
            msg.sender == worker ||
            msg.sender == policy.witness,
            "Not a party"
        );
        EscrowState prev = state;
        disputeReason = _reason;
        disputedAt = block.timestamp;
        state = EscrowState.Disputed;
        emit EscrowDisputed(0, msg.sender, _reason);
        emit EscrowStateChanged(0, uint8(prev), uint8(EscrowState.Disputed), msg.sender, uint64(block.timestamp), _reason);
    }

    /// @notice Neutral arbiter resolves a dispute by splitting the funded
    ///         amount: _workerAmount to the worker, remainder to the funder.
    function resolveDispute(uint256 _workerAmount) external onlyArbiter onlyState(EscrowState.Disputed) nonReentrant {
        require(_workerAmount <= fundedAmount, "Exceeds funded");
        address payTo = worker != address(0) ? worker : awardedWorker;
        require(payTo != address(0), "No worker");
        if (_workerAmount > 0) {
            token.safeTransfer(payTo, _workerAmount);
        }
        uint256 funderAmount = fundedAmount - _workerAmount;
        if (funderAmount > 0) {
            token.safeTransfer(policy.funder, funderAmount);
        }
        state = EscrowState.Released;
        emit DisputeResolved(payTo, address(token), _workerAmount, policy.funder, funderAmount, msg.sender);
        emit EscrowStateChanged(0, uint8(EscrowState.Disputed), uint8(EscrowState.Released), msg.sender, uint64(block.timestamp), disputeReason);
    }

    /// @notice If the arbiter never resolves a dispute within disputeWindow, the
    ///         worker can claim the full amount. Like checkout-inaction, the risk
    ///         of arbiter silence sits with the system, not the worker who showed
    ///         up. Disabled when disputeWindow == 0. Permissionless — funds can
    ///         only go to the predetermined worker.
    function claimAfterDisputeTimeout() external onlyState(EscrowState.Disputed) nonReentrant {
        require(policy.disputeWindow > 0, "No dispute window");
        require(block.timestamp > disputedAt + policy.disputeWindow, "Dispute window still open");
        address payTo = worker != address(0) ? worker : awardedWorker;
        require(payTo != address(0), "No worker");
        token.safeTransfer(payTo, fundedAmount);
        state = EscrowState.Released;
        emit EscrowReleased(0, address(token), fundedAmount, payTo);
        emit EscrowStateChanged(0, uint8(EscrowState.Disputed), uint8(EscrowState.Released), payTo, uint64(block.timestamp), disputeReason);
    }

    // ── Reads ───────────────────────────────────────────────────────────

    function witnessHistoryCount() external view returns (uint256) {
        return witnessHistory.length;
    }
}
