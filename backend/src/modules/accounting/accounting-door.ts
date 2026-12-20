/**
 * Accounting module door (2026-12-20 closure pack, pin-drift reversal).
 *
 * The single public surface other modules should import accounting
 * primitives through: money minor units, tenant currency, business-date
 * resolution, the posting service and the accounting boundaries guard.
 * Importing these through one door instead of five internal paths keeps
 * the cross-module coupling surface explicit (module-boundary ratchet)
 * and lets accounting internals move without touching every consumer.
 * The Nest module itself (accounting.module) is wired in app.module and
 * is deliberately not re-exported here.
 */
export * from './accounting-currency';
export * from './engines/money-minor-units.engine';
export * from './engines/accounting-date.engine';
export * from './accounting-posting.service';
export * from './accounting-boundaries';
export * from './accounting-tenant-foundation.service';
