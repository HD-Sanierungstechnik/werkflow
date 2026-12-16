/**
 * Rollen, Rechte und Tarifpakete.
 *
 * Tarife und Preise sind HYPOTHESEN aus dem Produktbriefing und müssen mit echten
 * Kunden validiert werden. Die Architektur trennt deshalb Preis (Abrechnung) und
 * Leistungsumfang (Entitlements), damit sich beides unabhängig ändern lässt.
 */
import type { Plan, Role } from './types.js';

export type Permission =
  | 'dashboard.read'
  | 'audit.read'
  | 'followup.approve'
  | 'followup.cancel'
  | 'quote.update_status'
  | 'settings.update'
  | 'memory.read'
  | 'memory.edit'
  | 'memory.delete'
  | 'memory.export'
  | 'integrations.manage'
  | 'customers.merge'
  | 'intake.manage'
  | 'opportunity.decide';

const ROLE_PERMISSIONS: Record<Role, readonly Permission[]> = {
  owner: [
    'dashboard.read', 'audit.read', 'followup.approve', 'followup.cancel', 'quote.update_status',
    'settings.update', 'memory.read', 'memory.edit', 'memory.delete', 'memory.export', 'integrations.manage',
    'customers.merge', 'intake.manage', 'opportunity.decide',
  ],
  admin: [
    'dashboard.read', 'audit.read', 'followup.approve', 'followup.cancel', 'quote.update_status',
    'settings.update', 'memory.read', 'memory.edit', 'memory.delete', 'integrations.manage',
    'customers.merge', 'intake.manage', 'opportunity.decide',
  ],
  // Mitarbeiter bearbeiten Anfragen; annehmen/ablehnen entscheidet der Inhaber bzw. Admin.
  staff: ['dashboard.read', 'followup.approve', 'followup.cancel', 'quote.update_status', 'memory.read', 'intake.manage'],
  viewer: ['dashboard.read'],
};

export function can(role: Role, permission: Permission): boolean {
  return ROLE_PERMISSIONS[role].includes(permission);
}

export class PermissionDenied extends Error {
  constructor(public readonly role: Role, public readonly permission: Permission) {
    super(`Rolle "${role}" hat keine Berechtigung für "${permission}".`);
    this.name = 'PermissionDenied';
  }
}

export function assertCan(role: Role, permission: Permission): void {
  if (!can(role, permission)) throw new PermissionDenied(role, permission);
}

export interface Entitlements {
  /** Hypothetischer Monatspreis in Cent (netto) – nur Anzeige, nicht abrechnungsrelevant. */
  priceHypothesisCents: number;
  maxMailboxes: number;
  maxFollowUpsPerMonth: number;
  /** Welche Nachfass-Schritte ohne Freigabe versendet werden dürfen (zusätzlich zur Einstellung). */
  autoSendSteps: number[];
}

export const PLANS: Record<Plan, Entitlements> = {
  starter: { priceHypothesisCents: 7900, maxMailboxes: 1, maxFollowUpsPerMonth: 100, autoSendSteps: [] },
  professional: { priceHypothesisCents: 14900, maxMailboxes: 3, maxFollowUpsPerMonth: 500, autoSendSteps: [1] },
  autonomous: { priceHypothesisCents: 29900, maxMailboxes: 10, maxFollowUpsPerMonth: 2000, autoSendSteps: [1, 2, 3] },
};

/**
 * Automatischer Versand braucht DREI Zustimmungen: Tarif erlaubt es, der Inhaber hat es
 * eingeschaltet, und der konkrete Schritt ist in beiden freigegeben.
 */
export function mayAutoSend(plan: Plan, settings: { autoSendEnabled: boolean; autoSendSteps: number[] }, step: number): boolean {
  return settings.autoSendEnabled && settings.autoSendSteps.includes(step) && PLANS[plan].autoSendSteps.includes(step);
}
