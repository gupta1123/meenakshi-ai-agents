import test from "node:test";
import assert from "node:assert/strict";
import { keepCdSettlementRow, requireCurrentCdCheck, requireCurrentCdConnector } from "./cd-credit-note-safety.ts";
import { completeCdSettlementRun } from "./live-cd.ts";

function database(rows) {
  return { from(table) {
    const query = { select() { return query; }, eq() { return query; }, order() { return query; }, limit() { return query; }, maybeSingle: async () => ({ data: rows[table] ?? null, error: null }) };
    return query;
  } };
}
test("old or missing CD snapshots cannot authorize single or bulk credit creation", async () => {
  for (const run of [null, { matchingVersion: null }, { matchingVersion: 0 }, { matchingVersion: 1 }, { matchingVersion: 2, readerVersion: "0.7.9" }]) {
    await assert.rejects(requireCurrentCdCheck(database({ evaluation_runs: run }), "company"), /needs verification/);
  }
  await requireCurrentCdCheck(database({ evaluation_runs: { matchingVersion: 2, readerVersion: "0.7.11" }, tally_connector_company_bindings: { connector_id: "connector" }, tally_connectors: { bridge_version: "0.7.11" } }), "company");
});
test("server checks need the reader update before a Tally read is queued", async () => {
  const binding = { connector_id: "connector" };
  for (const version of [null, "0.5.3", "0.4.3", "0.6.3", "0.7.10"]) await assert.rejects(requireCurrentCdConnector(database({ tally_connector_company_bindings: binding, tally_connectors: { bridge_version: version } }), "company"), /0.7.11/);
  await requireCurrentCdConnector(database({ tally_connector_company_bindings: binding, tally_connectors: { bridge_version: "0.7.11" } }), "company");
  await requireCurrentCdConnector(database({ tally_connector_company_bindings: binding, tally_connectors: { bridge_version: "0.7.11" } }), "company");
});
test("old connector evidence cannot overwrite the saved settlement snapshot", async () => {
  await assert.rejects(completeCdSettlementRun({}, { invoices: [] }), /needs verification/);
});
test("existing Credit Notes remain visible even on an otherwise ineligible invoice", () => {
  assert.equal(keepCdSettlementRow({ category: "not_eligible", creditNoteReferences: [] }), false);
  assert.equal(keepCdSettlementRow({ category: "not_eligible", creditNoteReferences: [{ voucherNumber: "CN15" }] }), true);
  assert.equal(keepCdSettlementRow({ category: "not_eligible", status: "credited" }), true);
  assert.equal(keepCdSettlementRow({ category: "needs_review", status: "credit_note_review" }), true);
});
