// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";

/// @title MidatoPay invoice registry (invoice cession pilot)
/// @notice Public record of each invoice of the pilot: hashes, statuses, dates and
/// ARS amounts in cents. It holds no funds, accepts no value and moves no USDC.
/// No personal data is stored: no CUIT, names, CVU or document contents.
/// @dev Nobody but CESSION_ROLE can move or burn a token. It moves a token only from
/// the issuer to the investor (`cede`) and burns it only through `collect`, once the
/// debtor's payment to the investor is confirmed. Users, including the holder, can
/// neither transfer, approve nor burn.
contract MidatoInvoiceRegistry is ERC721, AccessControl {
    bytes32 public constant REGISTRAR_ROLE = keccak256("REGISTRAR_ROLE");
    bytes32 public constant CESSION_ROLE = keccak256("CESSION_ROLE");

    enum Status { None, Sent, Accepted, Rejected, Published, OfferExpired, Taken, PaymentsConfirmed, Ceded, Collected, Defaulted }

    struct Invoice {
        Status status;
        bool fce;
        bool simulated;
        uint32 issueDate; // YYYYMMDD
        uint32 dueDate; // YYYYMMDD
        uint64 nominalCents;
        bytes32 invoiceHash;
        bytes32 frameworkHash;
        bytes32 termsHash;
    }

    /// `detail` codes of InvoiceStatusChanged.
    uint8 public constant DETAIL_NONE = 0;
    uint8 public constant DETAIL_EXPRESS = 1; // Sent -> Accepted
    uint8 public constant DETAIL_TACIT = 2; // Sent -> Accepted
    uint8 public constant DETAIL_NET_FAILED = 1; // Taken -> Published
    uint8 public constant DETAIL_ADMIN_RESOLVED = 2; // Taken -> Published

    mapping(uint256 tokenId => Invoice) private _invoices;

    event InvoiceRegistered(uint256 indexed tokenId, address indexed issuer, bytes32 invoiceHash, bytes32 frameworkHash,
        uint64 nominalCents, uint32 issueDate, uint32 dueDate, bool fce, bool simulated);
    event InvoiceStatusChanged(uint256 indexed tokenId, Status from, Status to, uint8 detail, bytes32 evidenceHash);
    event InvoiceTermsRecorded(uint256 indexed tokenId, bytes32 termsHash, bytes32 assignmentHash, uint16 rateBps,
        uint16 feeBps, uint32 termDays, uint64 discountCents, uint64 advanceCents, uint64 feeCents);
    event InvoiceCeded(uint256 indexed tokenId, address indexed from, address indexed to, bytes32 paymentEvidenceHash);
    event InvoiceCollected(uint256 indexed tokenId, address indexed holder, bytes32 paymentEvidenceHash);

    error TransfersDisabled();
    error InvalidTransition(Status from, Status to);
    error InvalidRegistration();
    error InvalidDetail(Status from, Status to, uint8 detail);
    error InvalidTerms();
    error InvalidCession();
    error InvalidEvidence();
    error InvalidRoles();

    /// @param admin DEFAULT_ADMIN_ROLE (Privy server wallet, distinct from the operator). It can grant and revoke roles.
    /// @param operator Privy server wallet with REGISTRAR_ROLE and CESSION_ROLE (plan D-13).
    constructor(address admin, address operator) ERC721("MidatoPay Invoice Registry", "MIDATO-INV") {
        if (admin == address(0) || operator == address(0) || admin == operator) revert InvalidRoles();
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(REGISTRAR_ROLE, operator);
        _grantRole(CESSION_ROLE, operator);
    }

    // ---------------------------------------------------------------- registrar

    /// @notice Mints the invoice token to the issuer's wallet with status Sent.
    function register(uint256 tokenId, address issuer, bytes32 invoiceHash, bytes32 frameworkHash, uint64 nominalCents,
        uint32 issueDate, uint32 dueDate, bool fce, bool simulated) external onlyRole(REGISTRAR_ROLE)
    {
        // A token ID that exists, or existed and was burned, can never be registered again.
        if (_invoices[tokenId].status != Status.None) revert InvalidRegistration();
        if (tokenId == 0 || issuer == address(0) || invoiceHash == bytes32(0) || frameworkHash == bytes32(0)) {
            revert InvalidRegistration();
        }
        if (nominalCents == 0 || !_validDate(issueDate) || !_validDate(dueDate) || dueDate <= issueDate) {
            revert InvalidRegistration();
        }
        _invoices[tokenId] = Invoice({
            status: Status.Sent,
            fce: fce,
            simulated: simulated,
            issueDate: issueDate,
            dueDate: dueDate,
            nominalCents: nominalCents,
            invoiceHash: invoiceHash,
            frameworkHash: frameworkHash,
            termsHash: bytes32(0)
        });
        // Plain _mint: the issuer is an EOA and must not be able to run code on receipt.
        _mint(issuer, tokenId);
        emit InvoiceRegistered(tokenId, issuer, invoiceHash, frameworkHash, nominalCents, issueDate, dueDate, fce, simulated);
        emit InvoiceStatusChanged(tokenId, Status.None, Status.Sent, DETAIL_NONE, invoiceHash);
    }

    /// @notice Status changes that do not move or burn the token.
    /// Allowed: Sent->Accepted (detail 1 express, 2 tacit), Sent->Rejected, Accepted->Published,
    /// Taken->Published (detail 1 net failed, 2 resolved by an admin), Published->OfferExpired,
    /// Ceded->Defaulted. Collected is reachable only through `collect`.
    function setStatus(uint256 tokenId, Status to, uint8 detail, bytes32 evidenceHash) external onlyRole(REGISTRAR_ROLE) {
        Status from = _invoices[tokenId].status;
        bool twoWay = (from == Status.Sent && to == Status.Accepted) || (from == Status.Taken && to == Status.Published);
        bool plain = (from == Status.Sent && to == Status.Rejected) || (from == Status.Accepted && to == Status.Published)
            || (from == Status.Published && to == Status.OfferExpired) || (from == Status.Ceded && to == Status.Defaulted);
        if (!twoWay && !plain) revert InvalidTransition(from, to);
        if (twoWay ? (detail != 1 && detail != 2) : detail != DETAIL_NONE) revert InvalidDetail(from, to, detail);
        _invoices[tokenId].status = to;
        emit InvoiceStatusChanged(tokenId, from, to, detail, evidenceHash);
    }

    /// @notice Records the terms accepted by the investor: Published -> Taken.
    function recordTaken(uint256 tokenId, bytes32 termsHash_, bytes32 assignmentHash, uint16 rateBps, uint16 feeBps,
        uint32 termDays, uint64 discountCents, uint64 advanceCents, uint64 feeCents) external onlyRole(REGISTRAR_ROLE)
    {
        Invoice storage inv = _invoices[tokenId];
        if (inv.status != Status.Published) revert InvalidTransition(inv.status, Status.Taken);
        if (termsHash_ == bytes32(0) || assignmentHash == bytes32(0) || termDays == 0) revert InvalidTerms();
        // The issuer's credit plus the discount is exactly the nominal; the fee is a share of the discount.
        if (uint256(advanceCents) + uint256(discountCents) != uint256(inv.nominalCents) || feeCents > discountCents) {
            revert InvalidTerms();
        }
        inv.status = Status.Taken;
        inv.termsHash = termsHash_;
        emit InvoiceTermsRecorded(tokenId, termsHash_, assignmentHash, rateBps, feeBps, termDays, discountCents, advanceCents, feeCents);
        emit InvoiceStatusChanged(tokenId, Status.Published, Status.Taken, DETAIL_NONE, termsHash_);
    }

    // ------------------------------------------------------------------ cession

    /// @notice Once the net and the fee are paid: Taken -> PaymentsConfirmed -> Ceded, moving the
    /// token from the issuer to the investor. The only way a token is ever moved.
    function cede(uint256 tokenId, address investor, bytes32 paymentEvidenceHash) external onlyRole(CESSION_ROLE) {
        Invoice storage inv = _invoices[tokenId];
        if (inv.status != Status.Taken) revert InvalidTransition(inv.status, Status.PaymentsConfirmed);
        if (paymentEvidenceHash == bytes32(0)) revert InvalidEvidence();
        address issuer = ownerOf(tokenId);
        if (investor == address(0) || investor == issuer) revert InvalidCession();
        emit InvoiceStatusChanged(tokenId, Status.Taken, Status.PaymentsConfirmed, DETAIL_NONE, paymentEvidenceHash);
        inv.status = Status.Ceded;
        // Internal transfer: needs no approval from the holder.
        _transfer(issuer, investor, tokenId);
        emit InvoiceCeded(tokenId, issuer, investor, paymentEvidenceHash);
        emit InvoiceStatusChanged(tokenId, Status.PaymentsConfirmed, Status.Ceded, DETAIL_NONE, paymentEvidenceHash);
    }

    /// @notice Once the debtor's payment to the investor is confirmed: Ceded (or Defaulted, late
    /// payment) -> Collected, burning the token in the same transaction. The only way a token is
    /// ever burned and the only way an invoice reaches Collected. Its data stays readable.
    function collect(uint256 tokenId, bytes32 paymentEvidenceHash) external onlyRole(CESSION_ROLE) {
        Invoice storage inv = _invoices[tokenId];
        Status from = inv.status;
        if (from != Status.Ceded && from != Status.Defaulted) revert InvalidTransition(from, Status.Collected);
        if (paymentEvidenceHash == bytes32(0)) revert InvalidEvidence();
        address holder = ownerOf(tokenId);
        inv.status = Status.Collected;
        _burn(tokenId);
        emit InvoiceCollected(tokenId, holder, paymentEvidenceHash);
        emit InvoiceStatusChanged(tokenId, from, Status.Collected, DETAIL_NONE, paymentEvidenceHash);
    }

    // ------------------------------------------------------------------- views

    /// @notice Invoice data. Status None means the token ID was never registered.
    function invoice(uint256 tokenId) external view returns (Invoice memory) {
        return _invoices[tokenId];
    }

    // -------------------------------------------- user transfers are disabled

    function approve(address, uint256) public pure override {
        revert TransfersDisabled();
    }

    function setApprovalForAll(address, bool) public pure override {
        revert TransfersDisabled();
    }

    function transferFrom(address, address, uint256) public pure override {
        revert TransfersDisabled();
    }

    function safeTransferFrom(address, address, uint256, bytes memory) public pure override {
        revert TransfersDisabled();
    }

    function supportsInterface(bytes4 interfaceId) public view override(ERC721, AccessControl) returns (bool) {
        return super.supportsInterface(interfaceId);
    }

    function _validDate(uint32 date) private pure returns (bool) {
        uint32 month = (date / 100) % 100;
        uint32 day = date % 100;
        return date >= 20000101 && date <= 99991231 && month >= 1 && month <= 12 && day >= 1 && day <= 31;
    }
}
