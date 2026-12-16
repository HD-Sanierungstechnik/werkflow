/**
 * Zugriffsrechte der Agenten auf das Gedächtnis (Need-to-know).
 *
 * Jeder Agent bekommt nur die Ebenen und Schlüssel, die er für seine Aufgabe braucht.
 * Geprüft VOR jeder Abfrage im Retrieval-Service, zusätzlich zur Mandantentrennung
 * in der Datenbank.
 */
import type { AgentName, MemoryLayer } from './model.js';

interface AgentScope {
  layers: MemoryLayer[];
  /** Erlaubte Schlüsselpräfixe. Leer = alle Schlüssel der erlaubten Ebenen. */
  keyPrefixes: string[];
  /** Darf personenbezogene Kundendaten sehen. */
  personalData: boolean;
  /** Darf Erinnerungen schreiben (immer nur als Vorschlag oder Beobachtung, außer Inhaber). */
  canWrite: boolean;
}

export const AGENT_SCOPES: Record<AgentName, AgentScope> = {
  customer: {
    layers: ['business', 'customer', 'operational', 'preference', 'decision'],
    keyPrefixes: ['company.', 'contact.', 'customer.', 'followup.no_contact_before', 'decision.', 'communication.'],
    personalData: true,
    canWrite: true,
  },
  revenue: {
    layers: ['business', 'customer', 'operational', 'preference', 'learning', 'decision'],
    keyPrefixes: ['company.name', 'company.rule', 'contact.', 'customer.agreement', 'customer.maintenance_due', 'customer.need', 'followup.', 'communication.', 'automation.', 'insight.followup', 'decision.'],
    personalData: true,
    canWrite: true,
  },
  content: {
    layers: ['business', 'preference'],
    keyPrefixes: ['company.name', 'company.trade', 'company.location', 'company.services', 'company.service_area', 'company.goal', 'communication.style'],
    personalData: false,
    canWrite: false,
  },
  reputation: {
    layers: ['business', 'customer', 'preference'],
    keyPrefixes: ['company.name', 'contact.preferred_channel', 'contact.address_form', 'communication.'],
    personalData: true,
    canWrite: false,
  },
  intelligence: {
    layers: ['business', 'operational', 'learning', 'preference', 'decision'],
    keyPrefixes: [],
    personalData: false,
    canWrite: true,
  },
};

export function agentMayRead(agent: AgentName, layer: MemoryLayer, key: string, personalData: boolean): boolean {
  const scope = AGENT_SCOPES[agent];
  if (!scope.layers.includes(layer)) return false;
  if (personalData && !scope.personalData) return false;
  if (scope.keyPrefixes.length === 0) return true;
  return scope.keyPrefixes.some((p) => key === p || key.startsWith(p));
}

export function agentMayWrite(agent: AgentName, layer: MemoryLayer, key: string, personalData: boolean): boolean {
  return AGENT_SCOPES[agent].canWrite && agentMayRead(agent, layer, key, personalData);
}

export class MemoryAccessDenied extends Error {
  constructor(agent: AgentName, what: string) {
    super(`Agent "${agent}" hat keinen Zugriff auf ${what}.`);
    this.name = 'MemoryAccessDenied';
  }
}
