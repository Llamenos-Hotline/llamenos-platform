import SwiftUI

/// The admin deletions that cannot be taken back from the app (#2540, #2575).
///
/// iOS counterpart of Android's `AdminDeletion` (#2543) and desktop's `ADMIN_DELETIONS`, with
/// the same copy: each action names its own consequence rather than a generic "Delete this
/// item?", because what an admin needs to be told differs per action — for a ban removal the
/// consequence *is* the point (the caller the hub excluded can reach the hotline again).
/// The two routing deletes Android does not expose (a shift override and a ring group) reuse
/// copy that already existed for them.
enum AdminDeletion: CaseIterable, Sendable {
    /// Remove a hub ban: the caller can reach the hotline again.
    case ban
    /// Remove a platform ban: the caller can reach every hub again.
    case platformBan
    /// Delete a custom field definition; notes keep the values they hold.
    case customField
    /// Archive a report category (the server archives; it never removes the row).
    case reportCategory
    /// Delete a shift: its hours may be left with nobody on shift.
    case shift
    /// Delete a shift override: the date goes back to the regular schedule.
    case shiftOverride
    /// Delete a ring group: its members stop being rung as that group.
    case ringGroup
    /// Revoke an unused invite: its link stops working.
    case invite
    /// Remove a member from the hub: they lose every role in it and its keys rotate.
    case removeMember
    /// Deactivate a member's account: they can no longer sign in anywhere.
    case deactivateMember

    /// Localisation keys of the dialog title, the consequence, and the destructive button.
    var copyKeys: (title: String, message: String, confirm: String) {
        switch self {
        case .ban:
            return ("ban_list_remove_confirm_title", "ban_list_remove_confirm_message", "ban_list_remove")
        case .platformBan:
            return ("platform_bans_remove_confirm_title", "platform_bans_remove_confirm_message", "ban_list_remove")
        case .customField:
            return ("field_delete", "custom_fields_delete_confirm", "field_delete")
        case .reportCategory:
            return ("report_types_archive_title", "report_types_archive_confirm", "report_types_archive_action")
        case .shift:
            return ("shifts_delete_confirm_title", "shifts_delete_confirm_message", "shifts_delete")
        case .shiftOverride:
            return ("shifts_overrides_delete", "shifts_overrides_delete_confirm", "shifts_overrides_delete")
        case .ringGroup:
            return ("shifts_ring_groups_delete", "shifts_ring_groups_delete_confirm", "shifts_ring_groups_delete")
        case .invite:
            return ("admin_invite_revoke_title", "admin_invite_revoke_message", "users_revoke_invite")
        case .removeMember:
            return ("admin_member_remove", "admin_member_remove_message", "admin_member_remove")
        case .deactivateMember:
            return ("admin_member_deactivate", "admin_member_deactivate_message", "admin_member_deactivate")
        }
    }

    var title: String { NSLocalizedString(copyKeys.title, comment: "Deletion dialog title") }
    var message: String { NSLocalizedString(copyKeys.message, comment: "Deletion consequence") }
    var confirmLabel: String { NSLocalizedString(copyKeys.confirm, comment: "Destructive button") }

    /// Prefix of the dialog's accessibility identifiers.
    var slug: String {
        switch self {
        case .ban: return "remove-ban"
        case .platformBan: return "remove-platform-ban"
        case .customField: return "delete-field"
        case .reportCategory: return "delete-category"
        case .shift: return "delete-shift"
        case .shiftOverride: return "delete-override"
        case .ringGroup: return "delete-ring-group"
        case .invite: return "revoke-invite"
        case .removeMember: return "remove-member"
        case .deactivateMember: return "deactivate-member"
        }
    }
}

/// A deletion the admin has asked for and not yet confirmed: what the dialog is about.
struct PendingDeletion: Identifiable, Sendable, Equatable {
    let action: AdminDeletion
    /// The row being deleted; the confirmation minted for it is bound to this id.
    let targetId: String
    /// Names the row for the admin (user data, so not localised); empty when there is none.
    let subject: String

    var id: String { "\(action)-\(targetId)" }

    init(_ action: AdminDeletion, targetId: String, subject: String = "") {
        self.action = action
        self.targetId = targetId
        self.subject = subject
    }
}

/// Proof that the admin confirmed one specific deletion.
///
/// The destructive view-model calls (`removeBan`, `removePlatformBan`, `deleteField`,
/// `deleteReportCategory`, `deleteShift`, `deleteOverride`, `deleteRingGroup`) each take one, so no screen
/// can delete without asking: there is no argument-less form to call by mistake, and a new
/// caller does not compile until it routes through `deletionConfirmation`. The guarantee
/// belongs to the action, not to whichever screen remembered to ask — the same mechanism as
/// Android's `DeletionConfirmed` (#2543) and desktop's (#2583), and the shape of
/// `DestructionConfirmed` for identity destruction (#2537).
///
/// The initialiser is `fileprivate` and only the confirm button of `deletionConfirmation`
/// (below, in this file) calls it, so the only way to hold one is for the admin to have pressed
/// the destructive button. It is bound to the action *and* the row the dialog was shown for,
/// so a confirmation of one row cannot be spent on another, nor an override's on a ban.
struct DeletionConfirmed: Sendable {
    let action: AdminDeletion
    let targetId: String

    fileprivate init(action: AdminDeletion, targetId: String) {
        self.action = action
        self.targetId = targetId
    }

    #if DEBUG
    /// What the confirm button of `deletionConfirmation` does, for unit tests, which cannot
    /// press an alert button. Compiled out of release builds, so it cannot weaken the guarantee
    /// that a shipped app only deletes what an admin confirmed.
    static func mintedForTesting(_ action: AdminDeletion, _ targetId: String) -> DeletionConfirmed {
        DeletionConfirmed(action: action, targetId: targetId)
    }
    #endif

    /// Whether this confirmation was minted for exactly `action` on `targetId`.
    func authorises(_ action: AdminDeletion, _ targetId: String) -> Bool {
        self.action == action && self.targetId == targetId
    }
}

extension DeletionConfirmed {
    /// The error shown, with nothing sent, when a confirmation is spent on the wrong deletion.
    static var mismatchMessage: String {
        NSLocalizedString("common_error", comment: "Error")
    }
}

extension View {
    /// Asks before a destructive admin action, and hands `onConfirmed` the only thing that can
    /// authorise it. Setting `pending` to a value presents the dialog; cancelling clears it.
    func deletionConfirmation(
        _ pending: Binding<PendingDeletion?>,
        onConfirmed: @escaping (DeletionConfirmed) -> Void
    ) -> some View {
        alert(
            pending.wrappedValue?.action.title ?? "",
            isPresented: Binding(
                get: { pending.wrappedValue != nil },
                set: { if !$0 { pending.wrappedValue = nil } }
            ),
            presenting: pending.wrappedValue
        ) { item in
            Button(NSLocalizedString("cancel", comment: "Cancel"), role: .cancel) {}
                .accessibilityIdentifier("cancel-\(item.action.slug)-button")
            Button(item.action.confirmLabel, role: .destructive) {
                onConfirmed(DeletionConfirmed(action: item.action, targetId: item.targetId))
            }
            .accessibilityIdentifier("confirm-\(item.action.slug)-button")
        } message: { item in
            Text(item.subject.isEmpty ? item.action.message : "\(item.subject)\n\n\(item.action.message)")
        }
    }
}
