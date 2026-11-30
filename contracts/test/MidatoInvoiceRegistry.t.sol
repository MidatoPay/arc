// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {IERC721} from "@openzeppelin/contracts/token/ERC721/IERC721.sol";
import {IERC721Errors} from "@openzeppelin/contracts/interfaces/draft-IERC6093.sol";
import {MidatoInvoiceRegistry} from "../src/MidatoInvoiceRegistry.sol";

contract MidatoInvoiceRegistryTest is Test {
    MidatoInvoiceRegistry internal registry;

    address internal admin = makeAddr("admin");
    address internal operator = makeAddr("operator");
    address internal issuer = makeAddr("issuer");
    address internal investor = makeAddr("investor");
    address internal stranger = makeAddr("stranger");

    uint256 internal constant TOKEN = uint256(keccak256("MIDATO|invoice|v1|00000000-0000-4000-8000-000000000001"));
    bytes32 internal constant INVOICE_HASH = keccak256("invoice");
    bytes32 internal constant FRAMEWORK_HASH = keccak256("framework");
    bytes32 internal constant TERMS_HASH = keccak256("terms");
    bytes32 internal constant ASSIGNMENT_HASH = keccak256("assignment");
    bytes32 internal constant PAYMENT_HASH = keccak256("net and fee paid");
    bytes32 internal constant COLLECT_HASH = keccak256("debtor paid investor");
    uint64 internal constant NOMINAL = 1_700_000_000; // ARS 17.000.000,00
    uint64 internal constant DISCOUNT = 47_536_618;
    uint64 internal constant ADVANCE = 1_652_463_382;
    uint64 internal constant FEE = 1_188_415;

    // Mirrors of the contract events, for vm.expectEmit.
    event InvoiceRegistered(uint256 indexed tokenId, address indexed issuer, bytes32 invoiceHash, bytes32 frameworkHash,
        uint64 nominalCents, uint32 issueDate, uint32 dueDate, bool fce, bool simulated);
    event InvoiceStatusChanged(uint256 indexed tokenId, MidatoInvoiceRegistry.Status from, MidatoInvoiceRegistry.Status to,
        uint8 detail, bytes32 evidenceHash);
    event InvoiceTermsRecorded(uint256 indexed tokenId, bytes32 termsHash, bytes32 assignmentHash, uint16 rateBps,
        uint16 feeBps, uint32 termDays, uint64 discountCents, uint64 advanceCents, uint64 feeCents);
    event InvoiceCeded(uint256 indexed tokenId, address indexed from, address indexed to, bytes32 paymentEvidenceHash);
    event InvoiceCollected(uint256 indexed tokenId, address indexed holder, bytes32 paymentEvidenceHash);
    event Transfer(address indexed from, address indexed to, uint256 indexed tokenId);

    function setUp() public {
        registry = new MidatoInvoiceRegistry(admin, operator);
    }

    // ------------------------------------------------------------- helpers

    function _register(uint256 tokenId) internal {
        vm.prank(operator);
        registry.register(tokenId, issuer, INVOICE_HASH, FRAMEWORK_HASH, NOMINAL, 20261125, 20261225, false, true);
    }

    function _toPublished(uint256 tokenId) internal {
        _register(tokenId);
        vm.startPrank(operator);
        registry.setStatus(tokenId, MidatoInvoiceRegistry.Status.Accepted, 2, keccak256("tacit"));
        registry.setStatus(tokenId, MidatoInvoiceRegistry.Status.Published, 0, keccak256("offer"));
        vm.stopPrank();
    }

    function _toTaken(uint256 tokenId) internal {
        _toPublished(tokenId);
        vm.prank(operator);
        registry.recordTaken(tokenId, TERMS_HASH, ASSIGNMENT_HASH, 3500, 250, 30, DISCOUNT, ADVANCE, FEE);
    }

    function _toCeded(uint256 tokenId) internal {
        _toTaken(tokenId);
        vm.prank(operator);
        registry.cede(tokenId, investor, PAYMENT_HASH);
    }

    function _status(uint256 tokenId) internal view returns (MidatoInvoiceRegistry.Status) {
        return registry.invoice(tokenId).status;
    }

    function _expectAccess(address account, bytes32 role) internal {
        vm.expectRevert(abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, account, role));
    }

    // ---------------------------------------------------------- constructor

    function test_constructorAssignsRolesToSeparateAddresses() public view {
        assertTrue(registry.hasRole(registry.DEFAULT_ADMIN_ROLE(), admin));
        assertTrue(registry.hasRole(registry.REGISTRAR_ROLE(), operator));
        assertTrue(registry.hasRole(registry.CESSION_ROLE(), operator));
        assertFalse(registry.hasRole(registry.DEFAULT_ADMIN_ROLE(), operator));
        assertFalse(registry.hasRole(registry.CESSION_ROLE(), admin));
        assertEq(registry.name(), "MidatoPay Invoice Registry");
        assertEq(registry.symbol(), "MIDATO-INV");
    }

    function test_constructorRejectsZeroOrSharedRoles() public {
        vm.expectRevert(MidatoInvoiceRegistry.InvalidRoles.selector);
        new MidatoInvoiceRegistry(address(0), operator);
        vm.expectRevert(MidatoInvoiceRegistry.InvalidRoles.selector);
        new MidatoInvoiceRegistry(admin, address(0));
        vm.expectRevert(MidatoInvoiceRegistry.InvalidRoles.selector);
        new MidatoInvoiceRegistry(operator, operator);
    }

    // --------------------------------------------------------------- roles

    function test_onlyRegistrarRegistersChangesStatusAndRecordsTerms() public {
        bytes32 role = registry.REGISTRAR_ROLE();
        address[3] memory others = [admin, issuer, stranger];
        for (uint256 i; i < others.length; i++) {
            vm.startPrank(others[i]);
            _expectAccess(others[i], role);
            registry.register(TOKEN, issuer, INVOICE_HASH, FRAMEWORK_HASH, NOMINAL, 20261125, 20261225, false, true);
            _expectAccess(others[i], role);
            registry.setStatus(TOKEN, MidatoInvoiceRegistry.Status.Accepted, 1, bytes32(0));
            _expectAccess(others[i], role);
            registry.recordTaken(TOKEN, TERMS_HASH, ASSIGNMENT_HASH, 3500, 250, 30, DISCOUNT, ADVANCE, FEE);
            vm.stopPrank();
        }
    }

    function test_onlyCessionRoleCedes() public {
        _toTaken(TOKEN);
        bytes32 role = registry.CESSION_ROLE();
        address[4] memory others = [admin, issuer, investor, stranger];
        for (uint256 i; i < others.length; i++) {
            vm.prank(others[i]);
            _expectAccess(others[i], role);
            registry.cede(TOKEN, investor, PAYMENT_HASH);
        }
        assertEq(registry.ownerOf(TOKEN), issuer);
    }

    function test_onlyCessionRoleBurnsThroughCollect() public {
        _toCeded(TOKEN);
        bytes32 role = registry.CESSION_ROLE();
        // Not even the holder (the investor), the issuer or the admin can burn.
        address[4] memory others = [admin, issuer, investor, stranger];
        for (uint256 i; i < others.length; i++) {
            vm.prank(others[i]);
            _expectAccess(others[i], role);
            registry.collect(TOKEN, COLLECT_HASH);
        }
        assertEq(registry.ownerOf(TOKEN), investor);
        assertEq(uint8(_status(TOKEN)), uint8(MidatoInvoiceRegistry.Status.Ceded));
    }

    function test_adminRevokesOperatorAndOperatorCanNoLongerOperate() public {
        _toTaken(TOKEN);
        bytes32 registrar = registry.REGISTRAR_ROLE();
        bytes32 cession = registry.CESSION_ROLE();
        vm.startPrank(admin);
        registry.revokeRole(registrar, operator);
        registry.revokeRole(cession, operator);
        vm.stopPrank();
        vm.startPrank(operator);
        _expectAccess(operator, registrar);
        registry.register(TOKEN + 1, issuer, INVOICE_HASH, FRAMEWORK_HASH, NOMINAL, 20261125, 20261225, false, true);
        _expectAccess(operator, cession);
        registry.cede(TOKEN, investor, PAYMENT_HASH);
        vm.stopPrank();
    }

    function test_operatorCannotGrantRoles() public {
        bytes32 cession = registry.CESSION_ROLE();
        bytes32 adminRole = registry.DEFAULT_ADMIN_ROLE();
        vm.prank(operator);
        _expectAccess(operator, adminRole);
        registry.grantRole(cession, stranger);
    }

    // ---------------------------------------------- user transfers disabled

    function test_userTransfersAndApprovalsRevertEvenForTheHolder() public {
        _register(TOKEN);
        vm.startPrank(issuer);
        vm.expectRevert(MidatoInvoiceRegistry.TransfersDisabled.selector);
        registry.transferFrom(issuer, stranger, TOKEN);
        vm.expectRevert(MidatoInvoiceRegistry.TransfersDisabled.selector);
        registry.safeTransferFrom(issuer, stranger, TOKEN);
        vm.expectRevert(MidatoInvoiceRegistry.TransfersDisabled.selector);
        registry.safeTransferFrom(issuer, stranger, TOKEN, "");
        vm.expectRevert(MidatoInvoiceRegistry.TransfersDisabled.selector);
        registry.approve(stranger, TOKEN);
        vm.expectRevert(MidatoInvoiceRegistry.TransfersDisabled.selector);
        registry.setApprovalForAll(stranger, true);
        vm.stopPrank();
        assertEq(registry.ownerOf(TOKEN), issuer);
        assertEq(registry.getApproved(TOKEN), address(0));
        assertFalse(registry.isApprovedForAll(issuer, stranger));
    }

    function test_cessionKeyCannotUseTheUserTransferFunctionsEither() public {
        _toCeded(TOKEN);
        vm.startPrank(operator);
        vm.expectRevert(MidatoInvoiceRegistry.TransfersDisabled.selector);
        registry.transferFrom(investor, stranger, TOKEN);
        vm.expectRevert(MidatoInvoiceRegistry.TransfersDisabled.selector);
        registry.safeTransferFrom(investor, stranger, TOKEN);
        vm.stopPrank();
        assertEq(registry.ownerOf(TOKEN), investor);
    }

    function test_noValueIsAccepted() public {
        vm.deal(stranger, 1 ether);
        vm.prank(stranger);
        (bool ok,) = address(registry).call{value: 1}("");
        assertFalse(ok);
        assertEq(address(registry).balance, 0);
    }

    // ------------------------------------------------------- full lifecycle

    function test_fullLifecycleEmitsEveryEventMovesThenBurnsTheToken() public {
        vm.startPrank(operator);
        vm.expectEmit(true, true, true, true, address(registry));
        emit Transfer(address(0), issuer, TOKEN);
        vm.expectEmit(true, true, false, true, address(registry));
        emit InvoiceRegistered(TOKEN, issuer, INVOICE_HASH, FRAMEWORK_HASH, NOMINAL, 20261125, 20261225, false, true);
        vm.expectEmit(true, false, false, true, address(registry));
        emit InvoiceStatusChanged(TOKEN, MidatoInvoiceRegistry.Status.None, MidatoInvoiceRegistry.Status.Sent, 0, INVOICE_HASH);
        registry.register(TOKEN, issuer, INVOICE_HASH, FRAMEWORK_HASH, NOMINAL, 20261125, 20261225, false, true);
        assertEq(registry.ownerOf(TOKEN), issuer);

        vm.expectEmit(true, false, false, true, address(registry));
        emit InvoiceStatusChanged(TOKEN, MidatoInvoiceRegistry.Status.Sent, MidatoInvoiceRegistry.Status.Accepted, 1, keccak256("express"));
        registry.setStatus(TOKEN, MidatoInvoiceRegistry.Status.Accepted, 1, keccak256("express"));

        vm.expectEmit(true, false, false, true, address(registry));
        emit InvoiceStatusChanged(TOKEN, MidatoInvoiceRegistry.Status.Accepted, MidatoInvoiceRegistry.Status.Published, 0, keccak256("offer"));
        registry.setStatus(TOKEN, MidatoInvoiceRegistry.Status.Published, 0, keccak256("offer"));

        vm.expectEmit(true, false, false, true, address(registry));
        emit InvoiceTermsRecorded(TOKEN, TERMS_HASH, ASSIGNMENT_HASH, 3500, 250, 30, DISCOUNT, ADVANCE, FEE);
        vm.expectEmit(true, false, false, true, address(registry));
        emit InvoiceStatusChanged(TOKEN, MidatoInvoiceRegistry.Status.Published, MidatoInvoiceRegistry.Status.Taken, 0, TERMS_HASH);
        registry.recordTaken(TOKEN, TERMS_HASH, ASSIGNMENT_HASH, 3500, 250, 30, DISCOUNT, ADVANCE, FEE);

        vm.expectEmit(true, false, false, true, address(registry));
        emit InvoiceStatusChanged(TOKEN, MidatoInvoiceRegistry.Status.Taken, MidatoInvoiceRegistry.Status.PaymentsConfirmed, 0, PAYMENT_HASH);
        vm.expectEmit(true, true, true, true, address(registry));
        emit Transfer(issuer, investor, TOKEN);
        vm.expectEmit(true, true, true, true, address(registry));
        emit InvoiceCeded(TOKEN, issuer, investor, PAYMENT_HASH);
        vm.expectEmit(true, false, false, true, address(registry));
        emit InvoiceStatusChanged(TOKEN, MidatoInvoiceRegistry.Status.PaymentsConfirmed, MidatoInvoiceRegistry.Status.Ceded, 0, PAYMENT_HASH);
        registry.cede(TOKEN, investor, PAYMENT_HASH);
        assertEq(registry.ownerOf(TOKEN), investor);
        assertEq(registry.balanceOf(issuer), 0);
        assertEq(registry.balanceOf(investor), 1);

        vm.expectEmit(true, true, true, true, address(registry));
        emit Transfer(investor, address(0), TOKEN);
        vm.expectEmit(true, true, false, true, address(registry));
        emit InvoiceCollected(TOKEN, investor, COLLECT_HASH);
        vm.expectEmit(true, false, false, true, address(registry));
        emit InvoiceStatusChanged(TOKEN, MidatoInvoiceRegistry.Status.Ceded, MidatoInvoiceRegistry.Status.Collected, 0, COLLECT_HASH);
        registry.collect(TOKEN, COLLECT_HASH);
        vm.stopPrank();

        // Burned: no owner and no balance, but the record stays readable.
        vm.expectRevert(abi.encodeWithSelector(IERC721Errors.ERC721NonexistentToken.selector, TOKEN));
        registry.ownerOf(TOKEN);
        assertEq(registry.balanceOf(investor), 0);
        MidatoInvoiceRegistry.Invoice memory inv = registry.invoice(TOKEN);
        assertEq(uint8(inv.status), uint8(MidatoInvoiceRegistry.Status.Collected));
        assertEq(inv.nominalCents, NOMINAL);
        assertEq(inv.invoiceHash, INVOICE_HASH);
        assertEq(inv.termsHash, TERMS_HASH);
        assertEq(inv.issueDate, 20261125);
        assertEq(inv.dueDate, 20261225);
        assertTrue(inv.simulated);
        assertFalse(inv.fce);
    }

    function test_rejectedAndExpiredOffersKeepTheTokenWithTheIssuer() public {
        _register(TOKEN);
        vm.prank(operator);
        registry.setStatus(TOKEN, MidatoInvoiceRegistry.Status.Rejected, 0, keccak256("rejected"));
        assertEq(registry.ownerOf(TOKEN), issuer);

        _toPublished(TOKEN + 1);
        vm.prank(operator);
        registry.setStatus(TOKEN + 1, MidatoInvoiceRegistry.Status.OfferExpired, 0, keccak256("expired"));
        assertEq(registry.ownerOf(TOKEN + 1), issuer);
        assertEq(uint8(_status(TOKEN + 1)), uint8(MidatoInvoiceRegistry.Status.OfferExpired));
    }

    function test_failedNetReturnsToPublishedThenCanBeTakenAndCededAgain() public {
        _toTaken(TOKEN);
        vm.startPrank(operator);
        registry.setStatus(TOKEN, MidatoInvoiceRegistry.Status.Published, 1, keccak256("net failed"));
        assertEq(uint8(_status(TOKEN)), uint8(MidatoInvoiceRegistry.Status.Published));
        registry.recordTaken(TOKEN, TERMS_HASH, ASSIGNMENT_HASH, 3500, 250, 30, DISCOUNT, ADVANCE, FEE);
        registry.setStatus(TOKEN, MidatoInvoiceRegistry.Status.Published, 2, keccak256("admin resolved"));
        registry.recordTaken(TOKEN, TERMS_HASH, ASSIGNMENT_HASH, 3500, 250, 30, DISCOUNT, ADVANCE, FEE);
        registry.cede(TOKEN, investor, PAYMENT_HASH);
        vm.stopPrank();
        assertEq(registry.ownerOf(TOKEN), investor);
    }

    function test_defaultKeepsTheTokenAndLatePaymentStillBurnsIt() public {
        _toCeded(TOKEN);
        vm.prank(operator);
        registry.setStatus(TOKEN, MidatoInvoiceRegistry.Status.Defaulted, 0, keccak256("defaulted"));
        assertEq(registry.ownerOf(TOKEN), investor);

        vm.expectEmit(true, false, false, true, address(registry));
        emit InvoiceStatusChanged(TOKEN, MidatoInvoiceRegistry.Status.Defaulted, MidatoInvoiceRegistry.Status.Collected, 0, COLLECT_HASH);
        vm.prank(operator);
        registry.collect(TOKEN, COLLECT_HASH);
        vm.expectRevert(abi.encodeWithSelector(IERC721Errors.ERC721NonexistentToken.selector, TOKEN));
        registry.ownerOf(TOKEN);
        assertEq(uint8(_status(TOKEN)), uint8(MidatoInvoiceRegistry.Status.Collected));
    }

    // ------------------------------------------------------------------ burn

    function test_collectOnlyFromCededOrDefaulted() public {
        _toPublished(TOKEN);
        vm.startPrank(operator);
        vm.expectRevert(abi.encodeWithSelector(MidatoInvoiceRegistry.InvalidTransition.selector,
            MidatoInvoiceRegistry.Status.Published, MidatoInvoiceRegistry.Status.Collected));
        registry.collect(TOKEN, COLLECT_HASH);
        registry.recordTaken(TOKEN, TERMS_HASH, ASSIGNMENT_HASH, 3500, 250, 30, DISCOUNT, ADVANCE, FEE);
        vm.expectRevert(abi.encodeWithSelector(MidatoInvoiceRegistry.InvalidTransition.selector,
            MidatoInvoiceRegistry.Status.Taken, MidatoInvoiceRegistry.Status.Collected));
        registry.collect(TOKEN, COLLECT_HASH);
        vm.expectRevert(abi.encodeWithSelector(MidatoInvoiceRegistry.InvalidTransition.selector,
            MidatoInvoiceRegistry.Status.None, MidatoInvoiceRegistry.Status.Collected));
        registry.collect(TOKEN + 1, COLLECT_HASH);
        vm.stopPrank();
        assertEq(registry.ownerOf(TOKEN), issuer);
    }

    function test_collectCannotRunTwiceAndRequiresEvidence() public {
        _toCeded(TOKEN);
        vm.startPrank(operator);
        vm.expectRevert(MidatoInvoiceRegistry.InvalidEvidence.selector);
        registry.collect(TOKEN, bytes32(0));
        registry.collect(TOKEN, COLLECT_HASH);
        vm.expectRevert(abi.encodeWithSelector(MidatoInvoiceRegistry.InvalidTransition.selector,
            MidatoInvoiceRegistry.Status.Collected, MidatoInvoiceRegistry.Status.Collected));
        registry.collect(TOKEN, COLLECT_HASH);
        vm.stopPrank();
    }

    function test_setStatusCannotReachCollected() public {
        _toCeded(TOKEN);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(MidatoInvoiceRegistry.InvalidTransition.selector,
            MidatoInvoiceRegistry.Status.Ceded, MidatoInvoiceRegistry.Status.Collected));
        registry.setStatus(TOKEN, MidatoInvoiceRegistry.Status.Collected, 0, COLLECT_HASH);
        assertEq(registry.ownerOf(TOKEN), investor);
    }

    function test_burnedTokenIdCanNeverBeRegisteredAgain() public {
        _toCeded(TOKEN);
        vm.startPrank(operator);
        registry.collect(TOKEN, COLLECT_HASH);
        vm.expectRevert(MidatoInvoiceRegistry.InvalidRegistration.selector);
        registry.register(TOKEN, issuer, INVOICE_HASH, FRAMEWORK_HASH, NOMINAL, 20261125, 20261225, false, true);
        vm.stopPrank();
    }

    // ---------------------------------------------------- invalid transitions

    function test_invalidTransitionsRevert() public {
        _register(TOKEN);
        vm.startPrank(operator);
        vm.expectRevert(abi.encodeWithSelector(MidatoInvoiceRegistry.InvalidTransition.selector,
            MidatoInvoiceRegistry.Status.Sent, MidatoInvoiceRegistry.Status.Taken));
        registry.setStatus(TOKEN, MidatoInvoiceRegistry.Status.Taken, 0, bytes32(0));
        vm.expectRevert(abi.encodeWithSelector(MidatoInvoiceRegistry.InvalidTransition.selector,
            MidatoInvoiceRegistry.Status.Sent, MidatoInvoiceRegistry.Status.Published));
        registry.setStatus(TOKEN, MidatoInvoiceRegistry.Status.Published, 0, bytes32(0));
        vm.expectRevert(abi.encodeWithSelector(MidatoInvoiceRegistry.InvalidTransition.selector,
            MidatoInvoiceRegistry.Status.Sent, MidatoInvoiceRegistry.Status.Taken));
        registry.recordTaken(TOKEN, TERMS_HASH, ASSIGNMENT_HASH, 3500, 250, 30, DISCOUNT, ADVANCE, FEE);
        vm.expectRevert(abi.encodeWithSelector(MidatoInvoiceRegistry.InvalidTransition.selector,
            MidatoInvoiceRegistry.Status.Sent, MidatoInvoiceRegistry.Status.PaymentsConfirmed));
        registry.cede(TOKEN, investor, PAYMENT_HASH);
        vm.expectRevert(abi.encodeWithSelector(MidatoInvoiceRegistry.InvalidTransition.selector,
            MidatoInvoiceRegistry.Status.None, MidatoInvoiceRegistry.Status.Accepted));
        registry.setStatus(TOKEN + 1, MidatoInvoiceRegistry.Status.Accepted, 1, bytes32(0));
        vm.stopPrank();
    }

    function test_cedeFromPublishedReverts() public {
        _toPublished(TOKEN);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(MidatoInvoiceRegistry.InvalidTransition.selector,
            MidatoInvoiceRegistry.Status.Published, MidatoInvoiceRegistry.Status.PaymentsConfirmed));
        registry.cede(TOKEN, investor, PAYMENT_HASH);
    }

    function test_collectedIsFinal() public {
        _toCeded(TOKEN);
        vm.startPrank(operator);
        registry.collect(TOKEN, COLLECT_HASH);
        vm.expectRevert(abi.encodeWithSelector(MidatoInvoiceRegistry.InvalidTransition.selector,
            MidatoInvoiceRegistry.Status.Collected, MidatoInvoiceRegistry.Status.Defaulted));
        registry.setStatus(TOKEN, MidatoInvoiceRegistry.Status.Defaulted, 0, bytes32(0));
        vm.stopPrank();
    }

    function test_detailCodesAreValidated() public {
        _register(TOKEN);
        vm.startPrank(operator);
        vm.expectRevert(abi.encodeWithSelector(MidatoInvoiceRegistry.InvalidDetail.selector,
            MidatoInvoiceRegistry.Status.Sent, MidatoInvoiceRegistry.Status.Accepted, uint8(0)));
        registry.setStatus(TOKEN, MidatoInvoiceRegistry.Status.Accepted, 0, bytes32(0));
        vm.expectRevert(abi.encodeWithSelector(MidatoInvoiceRegistry.InvalidDetail.selector,
            MidatoInvoiceRegistry.Status.Sent, MidatoInvoiceRegistry.Status.Accepted, uint8(3)));
        registry.setStatus(TOKEN, MidatoInvoiceRegistry.Status.Accepted, 3, bytes32(0));
        vm.expectRevert(abi.encodeWithSelector(MidatoInvoiceRegistry.InvalidDetail.selector,
            MidatoInvoiceRegistry.Status.Sent, MidatoInvoiceRegistry.Status.Rejected, uint8(1)));
        registry.setStatus(TOKEN, MidatoInvoiceRegistry.Status.Rejected, 1, bytes32(0));
        vm.stopPrank();
    }

    // ------------------------------------------------------------ validation

    function test_invalidRegistrationsRevert() public {
        vm.startPrank(operator);
        vm.expectRevert(MidatoInvoiceRegistry.InvalidRegistration.selector);
        registry.register(0, issuer, INVOICE_HASH, FRAMEWORK_HASH, NOMINAL, 20261125, 20261225, false, true);
        vm.expectRevert(MidatoInvoiceRegistry.InvalidRegistration.selector);
        registry.register(TOKEN, address(0), INVOICE_HASH, FRAMEWORK_HASH, NOMINAL, 20261125, 20261225, false, true);
        vm.expectRevert(MidatoInvoiceRegistry.InvalidRegistration.selector);
        registry.register(TOKEN, issuer, bytes32(0), FRAMEWORK_HASH, NOMINAL, 20261125, 20261225, false, true);
        vm.expectRevert(MidatoInvoiceRegistry.InvalidRegistration.selector);
        registry.register(TOKEN, issuer, INVOICE_HASH, bytes32(0), NOMINAL, 20261125, 20261225, false, true);
        vm.expectRevert(MidatoInvoiceRegistry.InvalidRegistration.selector);
        registry.register(TOKEN, issuer, INVOICE_HASH, FRAMEWORK_HASH, 0, 20261125, 20261225, false, true);
        vm.expectRevert(MidatoInvoiceRegistry.InvalidRegistration.selector);
        registry.register(TOKEN, issuer, INVOICE_HASH, FRAMEWORK_HASH, NOMINAL, 20261225, 20261125, false, true);
        vm.expectRevert(MidatoInvoiceRegistry.InvalidRegistration.selector);
        registry.register(TOKEN, issuer, INVOICE_HASH, FRAMEWORK_HASH, NOMINAL, 20261125, 20261125, false, true);
        vm.expectRevert(MidatoInvoiceRegistry.InvalidRegistration.selector);
        registry.register(TOKEN, issuer, INVOICE_HASH, FRAMEWORK_HASH, NOMINAL, 20261325, 20261425, false, true);
        vm.expectRevert(MidatoInvoiceRegistry.InvalidRegistration.selector);
        registry.register(TOKEN, issuer, INVOICE_HASH, FRAMEWORK_HASH, NOMINAL, 19991231, 20261225, false, true);
        registry.register(TOKEN, issuer, INVOICE_HASH, FRAMEWORK_HASH, NOMINAL, 20261125, 20261225, false, true);
        vm.expectRevert(MidatoInvoiceRegistry.InvalidRegistration.selector);
        registry.register(TOKEN, issuer, INVOICE_HASH, FRAMEWORK_HASH, NOMINAL, 20261125, 20261225, false, true);
        vm.stopPrank();
    }

    function test_invalidTermsRevert() public {
        _toPublished(TOKEN);
        vm.startPrank(operator);
        vm.expectRevert(MidatoInvoiceRegistry.InvalidTerms.selector);
        registry.recordTaken(TOKEN, bytes32(0), ASSIGNMENT_HASH, 3500, 250, 30, DISCOUNT, ADVANCE, FEE);
        vm.expectRevert(MidatoInvoiceRegistry.InvalidTerms.selector);
        registry.recordTaken(TOKEN, TERMS_HASH, bytes32(0), 3500, 250, 30, DISCOUNT, ADVANCE, FEE);
        vm.expectRevert(MidatoInvoiceRegistry.InvalidTerms.selector);
        registry.recordTaken(TOKEN, TERMS_HASH, ASSIGNMENT_HASH, 3500, 250, 0, DISCOUNT, ADVANCE, FEE);
        vm.expectRevert(MidatoInvoiceRegistry.InvalidTerms.selector);
        registry.recordTaken(TOKEN, TERMS_HASH, ASSIGNMENT_HASH, 3500, 250, 30, DISCOUNT, ADVANCE + 1, FEE);
        vm.expectRevert(MidatoInvoiceRegistry.InvalidTerms.selector);
        registry.recordTaken(TOKEN, TERMS_HASH, ASSIGNMENT_HASH, 3500, 250, 30, DISCOUNT, ADVANCE, DISCOUNT + 1);
        vm.stopPrank();
    }

    function test_invalidCessionReverts() public {
        _toTaken(TOKEN);
        vm.startPrank(operator);
        vm.expectRevert(MidatoInvoiceRegistry.InvalidCession.selector);
        registry.cede(TOKEN, address(0), PAYMENT_HASH);
        vm.expectRevert(MidatoInvoiceRegistry.InvalidCession.selector);
        registry.cede(TOKEN, issuer, PAYMENT_HASH);
        vm.expectRevert(MidatoInvoiceRegistry.InvalidEvidence.selector);
        registry.cede(TOKEN, investor, bytes32(0));
        vm.stopPrank();
        assertEq(registry.ownerOf(TOKEN), issuer);
    }

    function testFuzz_registerWithValidAmountsAndDates(uint256 tokenId, uint64 nominal, uint32 issueDay, uint16 term,
        bool fce, bool simulated) public
    {
        vm.assume(tokenId != 0 && nominal != 0 && term != 0);
        uint32 issueDate = 20260101 + (issueDay % 28); // January 2026, always a valid date
        uint32 dueDate = issueDate + 100 * (1 + (term % 11)); // same day of a later month, Feb..Dec 2026
        vm.prank(operator);
        registry.register(tokenId, issuer, INVOICE_HASH, FRAMEWORK_HASH, nominal, issueDate, dueDate, fce, simulated);
        MidatoInvoiceRegistry.Invoice memory inv = registry.invoice(tokenId);
        assertEq(uint8(inv.status), uint8(MidatoInvoiceRegistry.Status.Sent));
        assertEq(inv.nominalCents, nominal);
        assertEq(inv.issueDate, issueDate);
        assertEq(inv.dueDate, dueDate);
        assertEq(inv.fce, fce);
        assertEq(inv.simulated, simulated);
        assertEq(registry.ownerOf(tokenId), issuer);
    }

    // --------------------------------------------------------------- ERC-165

    function test_supportsErc721AndAccessControl() public view {
        assertTrue(registry.supportsInterface(type(IERC721).interfaceId));
        assertTrue(registry.supportsInterface(type(IAccessControl).interfaceId));
        assertTrue(registry.supportsInterface(0x01ffc9a7)); // ERC-165
        assertFalse(registry.supportsInterface(0xffffffff));
    }
}
