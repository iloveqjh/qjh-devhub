import assert from 'node:assert/strict';
import test from 'node:test';
import { handleLifecycle, summarizeEngagement } from '../src/lifecycle.mjs';

const privateScope = 'Private retailer terms and service limits';
const criteria = ['A customer can submit a ticket'];
const sharedScope = { scope: 'Implement the ticket intake form', criteria };

function fixture() {
  const state = { opportunities: [], engagements: [], projects: [], tasks: [], candidates: [] };
  const action = (name, payload) => handleLifecycle(state, name, payload);
  const opportunity = action('opportunity.create', { name: 'Synthetic opportunity', client: 'Synthetic customer' });
  action('opportunity.update', { id: opportunity.id, expectedRevision: 1, status: 'ready', scope: privateScope, criteria });
  return { state, action, opportunity };
}

function start(action, opportunity, extras = {}) {
  return action('engagement.start', {
    id: opportunity.id, expectedRevision: opportunity.revision, scope: privateScope, criteria,
    confirmation: 'Synthetic confirmation from the owner', taskTitle: 'Ticket intake', ...extras,
  });
}

test('only a current quote can be confirmed and project projection omits commercial evidence', () => {
  const { state, action, opportunity } = fixture();
  const quote = () => action('opportunity.quote.create', { id: opportunity.id, expectedRevision: opportunity.revision, amountCents: 560000, currency: 'cny' });
  const first = quote();
  const second = quote();
  function confirm(quoteId) {
    return action('opportunity.quote.confirm', { id: opportunity.id, expectedRevision: opportunity.revision, quoteId, source: 'Private email reference', confirmedBy: 'Client approver' });
  }
  assert.throws(() => confirm(first.id), { statusCode: 409 });
  assert.throws(() => start(action, opportunity, { quoteId: second.id }), { statusCode: 409 });
  assert.equal(confirm(second.id).confirmation.confirmedBy, 'Client approver');
  const agreement = action('opportunity.agreement.record', { id: opportunity.id, expectedRevision: opportunity.revision, quoteId: second.id, reference: 'Specimen commercial confirmation', confirmedBy: 'Synthetic approver' });
  const engagement = start(action, opportunity, { quoteId: second.id, agreementId: agreement.id, developmentScope: sharedScope });
  assert.equal(engagement.quoteId, second.id);
  assert.equal(engagement.agreementId, agreement.id);
  assert.equal(engagement.history[0].developmentProjection.scope, sharedScope.scope);
  assert.equal(second.version, 2);
  assert.equal(agreement.version, 1);
  assert.equal(state.tasks[0].description, sharedScope.scope);
  assert.doesNotMatch(JSON.stringify(state.tasks), /Private|560000|approver/);
});

test('a scope revision retires quote authority without deleting evidence and holds only selected work', () => {
  const { action, opportunity, state } = fixture();
  const quote = action('opportunity.quote.create', { id: opportunity.id, expectedRevision: opportunity.revision, amountCents: 500, currency: 'CNY' });
  action('opportunity.quote.confirm', { id: opportunity.id, expectedRevision: opportunity.revision, quoteId: quote.id, source: 'Receipt', confirmedBy: 'User' });
  action('opportunity.update', { id: opportunity.id, expectedRevision: opportunity.revision, status: 'ready', scope: 'Renewed terms', criteria });
  assert.equal(opportunity.activeQuoteId, null);
  assert.ok(quote.confirmation);
  assert.throws(() => start(action, opportunity, { quoteId: quote.id }), { statusCode: 409 });
  const engagement = start(action, opportunity, { scope: 'Renewed terms', developmentScope: sharedScope });
  const first = state.tasks[0];
  state.tasks.push({ id: 'other', projectId: engagement.projectId, scopeHold: false });
  action('engagement.change', { id: engagement.id, expectedRevision: 1, scope: 'Changed private scope', criteria,
    confirmation: 'Scope revision source', affectedTaskIds: [first.id], developmentScope: { ...sharedScope, scope: 'Implement assignment' } });
  assert.equal(first.scopeHold, true);
  assert.equal(first.pendingCommercialScope.revision, 2);
  assert.equal(first.pendingCommercialScope.scope, 'Implement assignment');
  assert.equal(state.tasks.at(-1).scopeHold, false);
  assert.equal(engagement.history[0].developmentProjection.scope, sharedScope.scope);
});

test('acceptance, handover, and payment maintain independent facts and scope history', () => {
  const { state, action, opportunity } = fixture();
  const engagement = start(action, opportunity);
  const observe = (data) => action('engagement.observe', { id: engagement.id, notes: 'Recorded by owner', ...data });
  observe({ type: 'acceptance' });
  assert.equal(summarizeEngagement(engagement).acceptance, 'recorded');
  assert.throws(() => observe({ type: 'acceptance', outcome: 'conditional', conditions: [], externalActor: 'Client', sourceRef: 'Email' }), { statusCode: 400 });
  observe({ type: 'acceptance', outcome: 'conditional', conditions: ['Verify the new display'], externalActor: 'Client', sourceRef: 'Email' });
  observe({ type: 'handover', outcome: 'completed', sourceRef: 'Owner checklist' });
  observe({ type: 'acceptance', outcome: 'rejected', milestone: 'Billing', externalActor: 'Client', sourceRef: 'Email' });
  state.candidates.push({ id: 'stale', projectId: engagement.projectId, taskId: state.tasks[0].id, revision: 99, digest: 'draft' });
  assert.throws(() => observe({ type: 'acceptance', candidateId: 'stale', outcome: 'accepted', externalActor: 'Client', sourceRef: 'Email' }), { statusCode: 409 });
  const summary = summarizeEngagement(engagement);
  assert.equal(summary.acceptance, 'conditional');
  assert.equal(summary.handover, 'completed');
  assert.equal(summary.milestones[0].acceptance, 'rejected');
  assert.equal(summary.payment.status, 'unplanned');
  action('engagement.change', { id: engagement.id, expectedRevision: 1, scope: 'New scope', criteria, confirmation: 'Second agreement', affectedTaskIds: [] });
  assert.equal(summarizeEngagement(engagement).acceptance, 'pending');
  assert.equal(engagement.observations.length, 4);
});

test('payment plan matches currency and credits manual receipts with bounded reversals', () => {
  const { action, opportunity } = fixture();
  const engagement = start(action, opportunity);
  const node = { id: engagement.id, title: 'First milestone', amountCents: 600, currency: 'CNY', dueDate: '2025-01-03' };
  assert.throws(() => action('engagement.payment.add', { ...node, dueDate: '2025-02-30' }), { statusCode: 400 });
  const obligation = action('engagement.payment.add', node);
  const receipt = { id: engagement.id, type: 'payment', amountCents: 500, currency: 'CNY', obligationId: obligation.id, notes: 'Transfer A', receiptReference: 'A' };
  assert.throws(() => action('engagement.observe', { ...receipt, currency: 'USD' }), { statusCode: 409 });
  action('engagement.observe', receipt);
  assert.throws(() => action('engagement.observe', receipt), { statusCode: 409 });
  let payment = summarizeEngagement(engagement, '2025-01-04').payment;
  assert.equal(payment.obligations[0].status, 'partial_overdue');
  assert.equal(payment.obligations[0].remainingCents, 100);
  const receiptId = engagement.observations[0].id;
  action('engagement.payment.correct', { id: engagement.id, receiptId, notes: 'Partial refund', amountCents: 200 });
  assert.throws(() => action('engagement.payment.correct', { id: engagement.id, receiptId, notes: 'Exceeds balance', amountCents: 301 }), { statusCode: 409 });
  action('engagement.observe', { ...receipt, receiptReference: 'B', amountCents: 300 });
  action('engagement.observe', { ...receipt, receiptReference: 'C', amountCents: 12, currency: 'USD', obligationId: null });
  payment = summarizeEngagement(engagement, '2025-01-04').payment;
  assert.equal(payment.status, 'settled');
  assert.equal(payment.obligations[0].receivedCents, 600);
  assert.equal(payment.totals.find((item) => item.currency === 'USD').unallocatedCents, 12);
  assert.equal(engagement.observations[0].amountCents, 500);
});
