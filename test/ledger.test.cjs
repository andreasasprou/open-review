"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { buildProjection, foldReview, formatProjectionComment, prepareReviewPriorProjection, readProjectionComment, settlement, validateCandidate } =
	require("../engine/ledger/projection.cjs");
const { hashReviewTarget } = require("../engine/ledger/evidence.cjs");

const A = "a".repeat(40);
const B = "b".repeat(40);
const target = (head_sha = A) => ({ repository: "example-org/sample-app", pr_number: 1, base_ref: "main",
	base_sha: A, merge_base_sha: A, head_sha, trusted_reviewer_ref: B,
	evidence_bundle_sha256: "c".repeat(64), evidence_schema_version: 2 });
const checkIdentity = (head_sha = A) => ({ workflow_path: ".github/workflows/code-review.yaml",
	workflow_ref: "example-org/sample-app/.github/workflows/code-review.yaml@refs/heads/main",
	trusted_workflow_sha: B, workflow_run_id: "10", workflow_run_attempt: 1,
	workflow_job_id: 11, check_run_id: 12, check_suite_id: 13, app_slug: "github-actions", head_sha });

function modelFinding(overrides = {}) {
	return { stable_id: "OR-1", severity: "P1", reachability: "normal_path", likelihood: "medium",
		likely_consequence: "A request fails.", worst_credible_consequence: "A request fails and needs repair.",
		recoverability: "operational_intervention", proof_strength: "deterministic_static_proof",
		attribution: "introduced", risk_rationale: "A supported customer loses data.",
		disposition: "FIX_IN_PR", autonomous_eligibility: "YES", title: "Lost request",
		failure_scenario: "A normal request is lost.", approved_invariant: "Preserve every request.",
		where: "src/request.ts:10", evidence: "The changed write omits the requested row.",
		affected_lifecycle_planes: [], ...overrides };
}

function candidate(raw = modelFinding(), head = A) {
	return foldReview({ output: { new_findings: [raw], prior_issue_evaluations: [] }, target: target(head) });
}

function published(raw = modelFinding()) {
	return buildProjection({ candidate: candidate(raw), target: target(), checkIdentity: checkIdentity(), summaryCommentId: 99 });
}

test("v4 projection hashes and round-trips through Intavia's wire format", () => {
	const projection = published();
	const body = formatProjectionComment(projection);
	assert.ok(body.startsWith("<!-- codex-review:projection:v4 -->"));
	assert.deepEqual(readProjectionComment(body), projection);
	assert.deepEqual(settlement(projection.open_findings), {
		eligible_issue_ids: ["OR-1"], conclusion: "block", watcher_action: "autonomous_batch",
	});
});

test("a disallowed P1 follow-up is retained and coerced to owner decision", () => {
	const folded = candidate(modelFinding({ disposition: "FOLLOW_UP", autonomous_eligibility: "NO" }));
	assert.equal(folded.open_findings[0].disposition, "AUTHOR_DECISION");
	assert.match(folded.warnings[0], /owner decision/);
	assert.equal(settlement(folded.open_findings).watcher_action, "pause_for_human");
});

test("an omitted prior evaluation carries the existing finding forward", () => {
	const first = published();
	const second = foldReview({ output: { new_findings: [], prior_issue_evaluations: [] }, target: target(B), priorProjection: first });
	assert.equal(second.open_findings.length, 1);
	assert.equal(second.prior_issue_evaluations[0].result, "still_open");
	assert.equal(second.open_findings[0].failure_scenario, first.open_findings[0].failure_scenario);
	assert.match(second.warnings[0], /missing prior evaluation/);
	assert.equal(settlement(second.open_findings).conclusion, "block");
});

test("a still-open evaluation with filled evidence keeps the finding open", () => {
	const first = published();
	const second = foldReview({ output: { new_findings: [], prior_issue_evaluations: [
		{ stable_id: "OR-1", result: "still_open", finding: modelFinding(),
			evidence: "The new head still writes without the requested row.", decision_ref: null },
	] }, target: target(B), priorProjection: first });
	assert.deepEqual(second.open_findings.map((finding) => finding.stable_id), ["OR-1"]);
	assert.deepEqual(second.warnings, []);
	const projection = buildProjection({ candidate: second, target: target(B), checkIdentity: checkIdentity(B), summaryCommentId: 99 });
	assert.equal(projection.open_findings[0].stable_id, "OR-1");
});

test("surrounding whitespace in the review summary is trimmed, not rejected", () => {
	const folded = foldReview({ output: { review_markdown: "\n  Summary.  \n", new_findings: [], prior_issue_evaluations: [] },
		target: target() });
	assert.equal(folded.review_markdown, "Summary.");
});

test("a closing evaluation that rewords the approved invariant keeps the prior one", () => {
	const first = published(modelFinding({ approved_invariant: "Keep `pageSize` within the limit." }));
	const second = foldReview({ output: { new_findings: [], prior_issue_evaluations: [
		{ stable_id: "OR-1", result: "resolved_on_target", evidence: "The new head enforces the limit.",
			finding: modelFinding({ approved_invariant: "Keep pageSize within the limit." }) },
	] }, target: target(B), priorProjection: first });
	assert.deepEqual(second.open_findings, []);
	assert.equal(second.closed_findings[0].finding.approved_invariant, "Keep `pageSize` within the limit.");
});

test("first v4 round drops an unknown closing evaluation with a warning", () => {
	const output = require("./fixtures/first-v4-old-state-output.json");
	const folded = foldReview({ output, target: target(B), priorProjection: null });
	assert.deepEqual(folded.open_findings, []);
	assert.deepEqual(folded.prior_issue_evaluations, []);
	assert.match(folded.warnings.join("\n"), /RETRY-CONTROL-001.*unknown prior.*resolved_on_target/);
});

test("unknown still-open evaluation becomes a new finding", () => {
	const folded = foldReview({ output: { new_findings: [], prior_issue_evaluations: [
		{ stable_id: "OR-1", result: "still_open", finding: modelFinding() },
	] }, target: target(B), priorProjection: null });
	assert.deepEqual(folded.new_findings.map((finding) => finding.stable_id), ["OR-1"]);
	assert.deepEqual(folded.prior_issue_evaluations, []);
});

for (const result of ["withdrawn_as_unsupported", "superseded_by_human_decision"]) {
	test(`unknown ${result} evaluation is dropped with a warning`, () => {
		const folded = foldReview({ output: { new_findings: [], prior_issue_evaluations: [
			{ stable_id: "OR-1", result, finding: modelFinding() },
		] }, target: target(B), priorProjection: null });
		assert.deepEqual(folded.open_findings, []);
		assert.match(folded.warnings.join("\n"), new RegExp(`OR-1.*${result}.*dropped`));
	});
}

test("duplicate unknown still-open evaluation contributes one new finding", () => {
	const evaluation = { stable_id: "OR-1", result: "still_open", finding: modelFinding() };
	const folded = foldReview({ output: { new_findings: [], prior_issue_evaluations: [
		evaluation, evaluation,
	] }, target: target(B), priorProjection: null });
	assert.equal(folded.new_findings.length, 1);
	assert.match(folded.warnings.join("\n"), /duplicate|dropped/);
});

test("equivalent evaluations deduplicate after canonical key and nullable-field normalization", () => {
	const prior = published();
	const first = { stable_id: "OR-1", result: "still_open", finding: modelFinding(),
		evidence: null, challenge_ref: null, decision_ref: null };
	const second = { finding: { ...modelFinding() }, result: "still_open", stable_id: "OR-1" };
	const folded = foldReview({ output: { new_findings: [], prior_issue_evaluations: [first, second] },
		target: target(B), priorProjection: prior });
	assert.equal(folded.open_findings[0].disposition, prior.open_findings[0].disposition);
	assert.match(folded.warnings.join("\n"), /equivalent duplicate prior evaluation dropped/);
	assert.doesNotMatch(folded.warnings.join("\n"), /reconciliation conflict/);
});

test("conflicting unknown advisory evaluations publish an advisory owner decision", () => {
	const advisory = modelFinding({ severity: "P2", reachability: "theoretical" });
	const folded = foldReview({ output: { new_findings: [], prior_issue_evaluations: [
		{ stable_id: "OR-1", result: "still_open", finding: advisory },
		{ stable_id: "OR-1", result: "still_open", finding: { ...advisory, likelihood: "low" } },
	] }, target: target(B) });
	assert.equal(folded.open_findings[0].stable_id, "OR-1");
	assert.equal(folded.open_findings[0].disposition, "AUTHOR_DECISION");
	assert.equal(settlement(folded.open_findings).conclusion, "pass");
	assert.match(folded.warnings.join("\n"), /reconciliation conflict on OR-1: 2 evaluations disagreed; kept prior record as an owner decision/);
	assert.equal(buildProjection({ candidate: folded, target: target(B),
		checkIdentity: checkIdentity(B), summaryCommentId: 102 }).conclusion, "pass");
});

test("pre-existing unknown conflict remains blocking through finding normalization", () => {
	const folded = foldReview({ output: { new_findings: [], prior_issue_evaluations: [
		{ stable_id: "OR-1", result: "still_open", finding: modelFinding() },
		{ stable_id: "OR-1", result: "still_open", finding: modelFinding({
			severity: "P2", reachability: "compound_path", likelihood: "low",
			recoverability: "routine", attribution: "pre_existing",
		}) },
	] }, target: target(B) });
	assert.equal(folded.open_findings[0].stable_id, "OR-1");
	assert.equal(folded.open_findings[0].disposition, "AUTHOR_DECISION");
	assert.equal(folded.open_findings[0].autonomous_eligibility, "NO");
	assert.equal(buildProjection({ candidate: folded, target: target(B),
		checkIdentity: checkIdentity(B), summaryCommentId: 102 }).conclusion, "block");
});

test("pre-existing conflict on a closed ID recurs under a blocking identity", () => {
	const prior = published();
	const closed = foldReview({ output: { new_findings: [], prior_issue_evaluations: [
		{ stable_id: "OR-1", result: "resolved_on_target", evidence: "Fixed on B.", finding: modelFinding() },
	] }, target: target(B), priorProjection: prior });
	const closedProjection = buildProjection({ candidate: closed, target: target(B),
		checkIdentity: checkIdentity(B), summaryCommentId: 100 });
	const recurrence = foldReview({ output: { new_findings: [], prior_issue_evaluations: [
		{ stable_id: "OR-1", result: "still_open", finding: modelFinding() },
		{ stable_id: "OR-1", result: "still_open", finding: modelFinding({
			severity: "P2", reachability: "compound_path", likelihood: "low",
			recoverability: "routine", attribution: "pre_existing",
		}) },
	] }, target: target(B), priorProjection: closedProjection });
	assert.equal(recurrence.open_findings.length, 1);
	assert.notEqual(recurrence.open_findings[0].stable_id, "OR-1");
	assert.match(recurrence.open_findings[0].evidence, /Recurrence of prior finding OR-1/);
	assert.equal(recurrence.open_findings[0].disposition, "AUTHOR_DECISION");
	assert.equal(buildProjection({ candidate: recurrence, target: target(B),
		checkIdentity: checkIdentity(B), summaryCommentId: 101 }).conclusion, "block");
});

test("pre-existing unknown conflict survives the 25-finding advisory cap", () => {
	const advisories = Array.from({ length: 25 }, (_, index) => modelFinding({
			stable_id: `ADV-${index}`, severity: "P2", reachability: "normal_path",
		}));
	const folded = foldReview({ output: { new_findings: advisories, prior_issue_evaluations: [
		{ stable_id: "OR-1", result: "still_open", finding: modelFinding() },
		{ stable_id: "OR-1", result: "still_open", finding: modelFinding({
			severity: "P2", reachability: "compound_path", likelihood: "low",
			recoverability: "routine", attribution: "pre_existing",
		}) },
	] }, target: target(B) });
	assert.equal(folded.new_findings.length, 25);
	assert.ok(folded.open_findings.some((finding) => finding.stable_id === "OR-1" &&
		finding.disposition === "AUTHOR_DECISION"));
	assert.equal(buildProjection({ candidate: folded, target: target(B),
		checkIdentity: checkIdentity(B), summaryCommentId: 102 }).conclusion, "block");
});

test("conflicting unknown evaluations with no well-formed open member use a minimal blocker", () => {
	const folded = foldReview({ output: { new_findings: [], prior_issue_evaluations: [
		{ stable_id: "OR-1", result: "still_open", finding: modelFinding({ likelihood: { toString: null } }) },
		{ stable_id: "OR-1", result: "resolved_on_target", finding: modelFinding({ title: null }) },
	] }, target: target(B) });
	assert.equal(folded.open_findings[0].title, "Untitled finding OR-1");
	assert.equal(folded.open_findings[0].severity, "P1");
	assert.equal(folded.open_findings[0].reachability, "normal_path");
	assert.equal(settlement(folded.open_findings).conclusion, "block");
});

test("a malformed duplicate risk object publishes a blocker without throwing", () => {
	const prior = published();
	const folded = foldReview({ output: { new_findings: [], prior_issue_evaluations: [
		{ stable_id: "OR-1", result: "still_open", finding: modelFinding() },
		{ stable_id: "OR-1", result: "still_open", finding: modelFinding({ likelihood: { toString: null } }) },
	] }, target: target(B), priorProjection: prior });
	assert.equal(folded.open_findings[0].likelihood, prior.open_findings[0].likelihood);
	assert.equal(settlement(folded.open_findings).conclusion, "block");
	assert.equal(buildProjection({ candidate: folded, target: target(B),
		checkIdentity: checkIdentity(B), summaryCommentId: 102 }).conclusion, "block");
});

test("a stale duplicate challenge reference keeps the prior finding and publishes BLOCK", () => {
	const prior = published();
	const challenge = { stable_id: "OR-1", evidence: "Reassess this finding.", challenge_head_sha: A,
		comment_id: 52, actor_login: "sample-maintainer" };
	const folded = foldReview({ output: { new_findings: [], prior_issue_evaluations: [
		{ stable_id: "OR-1", result: "still_open", challenge_ref: "github-comment:51",
			finding: modelFinding({ severity: "P1" }) },
		{ stable_id: "OR-1", result: "still_open", challenge_ref: "github-comment:52",
			finding: modelFinding({ severity: "P0" }) },
	] }, target: target(B), priorProjection: prior, evidenceChallenges: [challenge] });
	assert.equal(folded.open_findings[0].severity, prior.open_findings[0].severity);
	assert.equal(settlement(folded.open_findings).conclusion, "block");
	assert.deepEqual(folded.consumed_evidence_challenge_refs, []);
	assert.equal(buildProjection({ candidate: folded, target: target(B),
		checkIdentity: checkIdentity(B), summaryCommentId: 102 }).conclusion, "block");
});

test("malformed unknown still-open evaluation is repaired without failing the round", () => {
	const folded = foldReview({ output: { new_findings: [], prior_issue_evaluations: [
		{ stable_id: "OR-1", result: "still_open", finding: modelFinding({ title: "" }) },
	] }, target: target(B), priorProjection: null });
	assert.equal(folded.open_findings[0].title, "A normal request is lost.");
	assert.equal(settlement(folded.open_findings).conclusion, "block");
});

test("a known closure followed by still_open keeps the blocker", () => {
	const prior = published();
	const folded = foldReview({ output: { new_findings: [], prior_issue_evaluations: [
		{ stable_id: "OR-1", result: "resolved_on_target", evidence: "Claimed fixed.", finding: modelFinding() },
		{ stable_id: "OR-1", result: "still_open", finding: modelFinding() },
	] }, target: target(B), priorProjection: prior });
	assert.equal(folded.open_findings[0].stable_id, "OR-1");
	assert.equal(settlement(folded.open_findings).conclusion, "block");
});

test("unknown conflicting still_open findings retain the latest well-formed member and block", () => {
	const folded = foldReview({ output: { new_findings: [], prior_issue_evaluations: [
		{ stable_id: "OR-1", result: "still_open", finding: modelFinding({ severity: "P2" }) },
		{ stable_id: "OR-1", result: "still_open", finding: modelFinding({ severity: "P1" }) },
	] }, target: target(B) });
	assert.equal(folded.open_findings[0].severity, "P1");
	assert.equal(folded.open_findings[0].disposition, "AUTHOR_DECISION");
	assert.equal(settlement(folded.open_findings).conclusion, "block");
});

test("converted blocker displaces the lowest-risk advisory at the 25-finding cap", () => {
	const advisories = Array.from({ length: 25 }, (_, index) => modelFinding({
		stable_id: `ADV-${index}`, severity: "P2", reachability: "theoretical",
	}));
	const blocker = modelFinding({ stable_id: "BLOCK-1", severity: "P1" });
	const folded = foldReview({ output: { new_findings: advisories,
		prior_issue_evaluations: [{ stable_id: "BLOCK-1", result: "still_open", finding: blocker }] },
		target: target(B) });
	assert.equal(folded.new_findings.length, 25);
	assert.ok(folded.open_findings.some((finding) => finding.stable_id === "BLOCK-1"));
	assert.equal(settlement(folded.open_findings).conclusion, "block");
});

test("unknown severe finding with invalid metadata stays open as a blocker", () => {
	const folded = foldReview({ output: { new_findings: [], prior_issue_evaluations: [
		{ stable_id: "OR-1", result: "still_open", finding: modelFinding({
			severity: "unknown", title: "", failure_scenario: "", evidence: "", where: "",
		}) },
	] }, target: target(B) });
	assert.equal(folded.open_findings[0].stable_id, "OR-1");
	assert.equal(folded.open_findings[0].title, "Untitled finding OR-1");
	assert.equal(settlement(folded.open_findings).conclusion, "block");
});

test("invalid known still-open reassessment cannot retain an older advisory risk", () => {
	const prior = published(modelFinding({ severity: "P2" }));
	for (const malformed of [{ severity: "P1", title: "" }, { severity: "unknown", where: "" }]) {
		const folded = foldReview({ output: { new_findings: [], prior_issue_evaluations: [
			{ stable_id: "OR-1", result: "still_open", finding: modelFinding(malformed) },
		] }, target: target(B), priorProjection: prior });
		assert.equal(folded.open_findings[0].stable_id, "OR-1");
		assert.equal(folded.open_findings[0].severity, "P1");
		assert.equal(settlement(folded.open_findings).conclusion, "block");
		assert.equal(buildProjection({ candidate: folded, target: target(B),
			checkIdentity: checkIdentity(B), summaryCommentId: 103 }).conclusion, "block");
	}
});

test("invalid reported ID gets a valid blocking identity", () => {
	const folded = foldReview({ output: { new_findings: [], prior_issue_evaluations: [
		{ stable_id: "bad id", result: "still_open", finding: modelFinding({ stable_id: "bad id" }) },
	] }, target: target(B) });
	assert.match(folded.open_findings[0].stable_id, /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/);
	assert.equal(settlement(folded.open_findings).conclusion, "block");
});

test("oversized multibyte evidence is repaired without dropping a blocker", () => {
	const folded = foldReview({ output: { new_findings: [], prior_issue_evaluations: [
		{ stable_id: "OR-1", result: "still_open", finding: modelFinding({ title: "", evidence: "🔒".repeat(2_000) }) },
	] }, target: target(B) });
	assert.equal(folded.open_findings[0].stable_id, "OR-1");
	assert.ok(Buffer.byteLength(folded.open_findings[0].evidence, "utf8") <= 4_000);
	assert.equal(settlement(folded.open_findings).conclusion, "block");
});

test("a closed ID reported still_open reappears under a linked fresh ID", () => {
	const prior = published();
	const closed = foldReview({ output: { new_findings: [], prior_issue_evaluations: [
		{ stable_id: "OR-1", result: "resolved_on_target", evidence: "Fixed on the later head.", finding: modelFinding() },
	] }, target: target(B), priorProjection: prior });
	const closedProjection = buildProjection({ candidate: closed, target: target(B),
		checkIdentity: checkIdentity(B), summaryCommentId: 100 });
	const recurrence = foldReview({ output: { new_findings: [], prior_issue_evaluations: [
		{ stable_id: "OR-1", result: "still_open", finding: modelFinding() },
	] }, target: target(B), priorProjection: closedProjection });
	assert.equal(recurrence.open_findings.length, 1);
	assert.notEqual(recurrence.open_findings[0].stable_id, "OR-1");
	assert.match(recurrence.open_findings[0].evidence, /OR-1/);
	assert.equal(settlement(recurrence.open_findings).conclusion, "block");
	const recurrenceProjection = buildProjection({ candidate: recurrence, target: target(B),
		checkIdentity: checkIdentity(B), summaryCommentId: 101 });
	const repeated = foldReview({ output: { new_findings: [], prior_issue_evaluations: [
		{ stable_id: "OR-1", result: "still_open", finding: modelFinding() },
	] }, target: target(B), priorProjection: recurrenceProjection });
	assert.equal(settlement(repeated.open_findings).conclusion, "block");
	assert.equal(new Set(repeated.open_findings.map((finding) => finding.stable_id)).size,
		repeated.open_findings.length);
});

test("generated reconciliation mixtures never pass or lose the open conflict finding", () => {
	const prior = published();
	const deferredBaseline = modelFinding({ reachability: "compound_path" });
	const deferDecision = { stable_id: "OR-1", kind: "DEFER_FOLLOW_UP", invariant: "Track this bug.",
		scope: "This PR", evidence: "Independent issue", tracker: "ENG-123", owner_or_triage: "the sample owner",
		decision_head_sha: A, comment_id: 50, actor_login: "sample-maintainer" };
	const deferred = foldReview({ output: { new_findings: [], prior_issue_evaluations: [
		{ stable_id: "OR-1", result: "still_open", finding: deferredBaseline },
	] }, target: target(B), priorProjection: published(deferredBaseline), humanDecisions: [deferDecision] });
	const deferredProjection = buildProjection({ candidate: deferred, target: target(B),
		checkIdentity: checkIdentity(B), summaryCommentId: 200, humanDecisions: [deferDecision] });
	const driftVariants = [
		{ severity: "P0" }, { reachability: "normal_path" }, { likelihood: "high" },
		{ recoverability: "irreversible" }, { attribution: "relied_upon" },
		{ proof_strength: "speculative" }, { likely_consequence: "Permanent request loss." },
		{ worst_credible_consequence: "All request data is lost." },
		{ affected_lifecycle_planes: ["external"] },
		{ risk_rationale: "Different risk reasoning." }, { title: "Changed title" },
		{ failure_scenario: "Different failure." }, { approved_invariant: "Different invariant." },
		{ where: "src/other.ts:20" }, { evidence: "Different evidence." },
		{ likelihood: { toString: null } }, { recoverability: { toString: null } },
		{ attribution: { toString: null } },
	];
	for (let seed = 0; seed < 64; seed += 1) {
		const id = `RISK-${seed}`;
		const severity = seed % 3 === 0 ? "P0" : "P1";
		const reachability = seed % 2 === 0 ? "normal_path" : "compound_path";
		const blocker = modelFinding({ stable_id: id, severity, reachability,
			...(seed % 5 === 0 ? { title: "" } : {}),
		});
		const advisoryCount = seed % 4 === 0 ? 25 : seed % 7;
		const newFindings = Array.from({ length: advisoryCount }, (_, index) => modelFinding({
			stable_id: `ADV-${seed}-${index}`, severity: "P2", reachability: "theoretical",
		}));
		const evaluations = [
			...(seed % 2 === 0 ? [{ stable_id: id, result: "resolved_on_target", finding: blocker }] : []),
			...(seed % 3 === 0 ? [{ stable_id: id, result: "still_open",
				finding: modelFinding({ stable_id: id, severity: "P2", reachability: "theoretical" }) }] : []),
			{ stable_id: id, result: "still_open", finding: blocker },
		];
		const folded = foldReview({ output: { new_findings: newFindings,
			prior_issue_evaluations: evaluations }, target: target(B) });
		assert.equal(settlement(folded.open_findings).conclusion, "block", `seed ${seed}`);
		assert.ok(folded.open_findings.some((finding) => finding.stable_id === id &&
			settlement([finding]).conclusion === "block"), `seed ${seed}`);
		assert.equal(buildProjection({ candidate: folded, target: target(B),
			checkIdentity: checkIdentity(B), summaryCommentId: seed + 1 }).conclusion, "block", `seed ${seed}`);
		const knownPrior = published(modelFinding({ stable_id: id, severity: "P2", reachability: "theoretical" }));
		const known = foldReview({ output: { new_findings: newFindings,
			prior_issue_evaluations: evaluations }, target: target(B), priorProjection: knownPrior });
		assert.ok(known.open_findings.some((finding) => finding.stable_id === id &&
			settlement([finding]).conclusion === "block"), `known seed ${seed}`);
		assert.equal(settlement(known.open_findings).conclusion, "block", `known seed ${seed}`);
		const reassessment = modelFinding({ reachability: "theoretical",
			...driftVariants[seed % driftVariants.length] });
		const baselineEvaluation = { stable_id: "OR-1", result: "still_open", finding: deferredBaseline };
		const expandedEvaluation = { stable_id: "OR-1", result: "still_open", finding: reassessment,
			...(seed % 19 === 17 ? { challenge_ref: "github-comment:999" } : {}),
			...(seed % 19 === 18 ? { decision_ref: "github-comment:999" } : {}) };
		const deferredEvaluations = seed % 2 ? [expandedEvaluation, baselineEvaluation]
			: [baselineEvaluation, expandedEvaluation];
		const drifted = foldReview({ output: { new_findings: newFindings,
			prior_issue_evaluations: deferredEvaluations }, target: target(A),
			priorProjection: deferredProjection, humanDecisions: [deferDecision] });
		assert.equal(drifted.open_findings.find((finding) => finding.stable_id === "OR-1").disposition,
			"AUTHOR_DECISION", `deferred seed ${seed}`);
		assert.equal(drifted.open_findings[0].decision_ref, "github-comment:50", `deferred ref seed ${seed}`);
		assert.equal(buildProjection({ candidate: drifted, target: target(A),
			checkIdentity: checkIdentity(A), summaryCommentId: seed + 201,
			humanDecisions: [deferDecision] }).conclusion, "block", `deferred seed ${seed}`);
		const conflictAdvisories = seed % 3 !== 0 ? Array.from({ length: 25 }, (_, index) =>
			modelFinding({ stable_id: `CAP-${seed}-${index}`, severity: "P2", reachability: "normal_path" })) : [];
		let conflictPrior = null;
		if (seed % 3 === 2) {
			const beforeClosure = published(modelFinding({ stable_id: id }));
			const closed = foldReview({ output: { new_findings: [], prior_issue_evaluations: [
				{ stable_id: id, result: "resolved_on_target", evidence: "Fixed on B.",
					finding: modelFinding({ stable_id: id }) },
			] }, target: target(B), priorProjection: beforeClosure });
			conflictPrior = buildProjection({ candidate: closed, target: target(B),
				checkIdentity: checkIdentity(B), summaryCommentId: seed + 300 });
		}
		const conflictCandidate = foldReview({ output: { new_findings: conflictAdvisories,
			prior_issue_evaluations: [
				{ stable_id: id, result: "still_open", finding: modelFinding({ stable_id: id }) },
				{ stable_id: id, result: "still_open", finding: modelFinding({ stable_id: id,
					severity: "P2", reachability: "compound_path", likelihood: "low",
					recoverability: "routine", attribution: "pre_existing",
					proof_strength: seed % 2 ? "inferred" : "speculative",
					affected_lifecycle_planes: seed % 2 ? ["provider_action"] : [],
				}) },
			] }, target: target(B), priorProjection: conflictPrior });
		const retained = conflictCandidate.open_findings.find((finding) =>
			finding.stable_id === id || finding.stable_id.startsWith(`${id}:recur:`));
		assert.ok(retained, `retained conflict seed ${seed}`);
		assert.equal(retained.disposition, "AUTHOR_DECISION", `conflict disposition seed ${seed}`);
		assert.equal(retained.autonomous_eligibility, "NO", `conflict autonomy seed ${seed}`);
		assert.ok(conflictCandidate.new_findings.some((finding) => finding.stable_id === retained.stable_id),
			`conflict survives cap seed ${seed}`);
		assert.equal(buildProjection({ candidate: conflictCandidate, target: target(B),
			checkIdentity: checkIdentity(B), summaryCommentId: seed + 500 }).conclusion,
			"block", `conflict projection seed ${seed}`);
	}
	const knownInvalid = foldReview({ output: { new_findings: [], prior_issue_evaluations: [
		{ stable_id: "OR-1", result: "still_open", finding: modelFinding({ title: "" }) },
	] }, target: target(B), priorProjection: prior });
	assert.equal(knownInvalid.open_findings[0].stable_id, "OR-1");
	assert.equal(settlement(knownInvalid.open_findings).conclusion, "block");
});

test("duplicate conflicts across finding fields and references always retain the advisory prior record", () => {
	const prior = published(modelFinding({ severity: "P2", reachability: "theoretical" }));
	const baseline = { ...prior.open_findings[0], last_evaluated_target: hashReviewTarget(target(B)) };
	const variants = [
		["stable_id", "OTHER"], ["severity", "P1"], ["reachability", "normal_path"],
		["likelihood", "high"], ["likely_consequence", "Larger loss."],
		["worst_credible_consequence", "Permanent loss."], ["recoverability", "irreversible"],
		["proof_strength", "speculative"], ["attribution", "relied_upon"],
		["risk_rationale", "Changed risk."], ["disposition", "AUTHOR_DECISION"],
		["autonomous_eligibility", "NO"], ["title", "Changed title"],
		["failure_scenario", "Changed scenario."], ["approved_invariant", "Changed invariant."],
		["where", "src/other.ts:1"], ["evidence", "Changed evidence."],
		["first_evidence_sha", B], ["last_evaluated_target", "bad hash"],
		["affected_lifecycle_planes", ["external"]],
		["decision_ref", "github-comment:999"],
		["follow_up", { tracker: "ENG-1", owner_or_triage: "the sample owner" }],
		["likelihood", { toString: null }], ["recoverability", { toString: null }],
		["attribution", { toString: null }],
	];
	const original = { stable_id: "OR-1", result: "still_open", finding: baseline };
	const cases = variants.map(([field, value]) => [field, {
		...original, finding: { ...baseline, [field]: value },
	}]);
	cases.push(["challenge_ref", { ...original, challenge_ref: "github-comment:999" }]);
	cases.push(["decision_ref", { ...original, decision_ref: "github-comment:999" }]);
	for (const [field, changed] of cases) {
		for (const evaluations of [[original, changed], [changed, original]]) {
			const folded = validateCandidate({ rawOutput: { review_markdown: "", inline_comments: [],
				new_findings: [], prior_issue_evaluations: evaluations }, target: target(B),
				priorProjection: prior, evidence: {} });
			const retained = folded.open_findings[0];
			assert.equal(retained.stable_id, "OR-1", field);
			assert.equal(retained.severity, "P2", field);
			assert.equal(retained.reachability, "theoretical", field);
			assert.equal(retained.disposition, "AUTHOR_DECISION", field);
			assert.equal(settlement(folded.open_findings).conclusion, "pass", field);
			assert.equal(folded.warnings.filter((warning) => warning.startsWith("reconciliation conflict on OR-1:")).length, 1, field);
			assert.equal(buildProjection({ candidate: folded, target: target(B),
				checkIdentity: checkIdentity(B), summaryCommentId: 104 }).conclusion, "pass", field);
		}
	}
});

test("more than 25 reachable blockers remain open and cannot produce PASS", () => {
	const newFindings = Array.from({ length: 25 }, (_, index) => modelFinding({ stable_id: `P1-${index}` }));
	const folded = foldReview({ output: { new_findings: newFindings,
		prior_issue_evaluations: [{ stable_id: "P1-25", result: "still_open",
			finding: modelFinding({ stable_id: "P1-25" }) }] }, target: target(B) });
	assert.equal(folded.open_findings.length, 26);
	assert.equal(settlement(folded.open_findings).conclusion, "block");
	assert.match(folded.warnings.join("\n"), /exceed.*cap/);
	const projection = buildProjection({ candidate: folded, target: target(B),
		checkIdentity: checkIdentity(B), summaryCommentId: 102 });
	assert.match(formatProjectionComment(projection), /codex-review:projection:v4/);
});

test("local overflow settlement states the cap exception in its summary", () => {
	const { buildLocalSettlement } = require("../engine/local-settlement.cjs");
	const newFindings = Array.from({ length: 25 }, (_, index) => modelFinding({ stable_id: `P1-${index}` }));
	const result = buildLocalSettlement({ output: { review_markdown: "## Verdict: BLOCK",
		state: { last_reviewed_head_sha: B }, inline_comments: [], new_findings: newFindings,
		prior_issue_evaluations: [{ stable_id: "P1-25", result: "still_open",
			finding: modelFinding({ stable_id: "P1-25" }) }] }, patch: "" });
	assert.equal(result.mergeGate.status, "BLOCK");
	assert.match(result.mergeGateSummary, /26 reachable blockers exceed the 25-finding cap/);
});

test("strict model evaluations use null for fields outside their result", () => {
	const first = published();
	const nullable = { evidence: null, challenge_ref: null, decision_ref: null };
	const stillOpen = foldReview({ output: { new_findings: [], prior_issue_evaluations: [{
		stable_id: "OR-1", result: "still_open", finding: modelFinding(), ...nullable }] },
		target: target(B), priorProjection: first });
	assert.equal(stillOpen.open_findings.length, 1);
	assert.deepEqual(stillOpen.prior_issue_evaluations, []);
	const resolved = foldReview({ output: { new_findings: [], prior_issue_evaluations: [{
		stable_id: "OR-1", result: "resolved_on_target", finding: modelFinding(),
		...nullable, evidence: "The changed write now preserves the row." }] },
		target: target(B), priorProjection: first });
	assert.equal(resolved.closed_findings[0].closure.result, "resolved_on_target");
	assert.deepEqual(Object.keys(resolved.prior_issue_evaluations[0]).sort(),
		["stable_id", "result", "finding", "evidence"].sort());
});

test("correction 3: an omitted repair evaluation does not make a later same-head resolution fail", () => {
	const first = published();
	const carried = foldReview({ output: { new_findings: [], prior_issue_evaluations: [] },
		target: target(B), priorProjection: first });
	assert.equal(carried.open_findings.length, 1);
	assert.equal(carried.prior_issue_evaluations[0].result, "still_open");
	const carriedProjection = buildProjection({ candidate: carried, target: target(B),
		checkIdentity: checkIdentity(B), summaryCommentId: 100 });
	const resolved = foldReview({ output: { new_findings: [], prior_issue_evaluations: [{
		stable_id: "OR-1", result: "resolved_on_target", evidence: "The changed write now preserves the row.",
		finding: modelFinding() }] }, target: target(B), priorProjection: carriedProjection,
		priorProjections: [{ comment_id: 99, projection: first }, { comment_id: 100, projection: carriedProjection }] });
	assert.equal(resolved.open_findings.length, 0);
	assert.equal(resolved.closed_findings[0].closure.result, "resolved_on_target");
});

test("conflicting resolutions preserve the substantive head for a same-head retry", () => {
	const first = published();
	const conflict = foldReview({ output: { new_findings: [], prior_issue_evaluations: [
		{ stable_id: "OR-1", result: "resolved_on_target", evidence: "First resolution claim.",
			finding: modelFinding() },
		{ stable_id: "OR-1", result: "resolved_on_target", evidence: "Different resolution claim.",
			finding: modelFinding() },
	] }, target: target(B), priorProjection: first });
	assert.equal(conflict.open_findings[0].stable_id, "OR-1");
	assert.equal(settlement(conflict.open_findings).conclusion, "block");
	const conflictProjection = buildProjection({ candidate: conflict, target: target(B),
		checkIdentity: checkIdentity(B), summaryCommentId: 100 });
	const resolved = foldReview({ output: { new_findings: [], prior_issue_evaluations: [
		{ stable_id: "OR-1", result: "resolved_on_target", evidence: "The write is fixed on B.",
			finding: modelFinding() },
	] }, target: target(B), priorProjection: conflictProjection,
		priorProjections: [{ comment_id: 99, projection: first },
			{ comment_id: 100, projection: conflictProjection }] });
	assert.equal(resolved.open_findings.length, 0);
	assert.equal(resolved.closed_findings[0].closure.result, "resolved_on_target");
	assert.equal(buildProjection({ candidate: resolved, target: target(B),
		checkIdentity: checkIdentity(B), summaryCommentId: 101 }).conclusion, "pass");
});

test("correction 5: omitted same-head evaluation cannot erase the last substantive head", () => {
	const first = published();
	const reaffirmed = foldReview({ output: { new_findings: [], prior_issue_evaluations: [{
		stable_id: "OR-1", result: "still_open", finding: modelFinding() }] },
		target: target(B), priorProjection: first });
	const reaffirmedProjection = buildProjection({ candidate: reaffirmed, target: target(B),
		checkIdentity: checkIdentity(B), summaryCommentId: 100 });
	const carried = foldReview({ output: { new_findings: [], prior_issue_evaluations: [] },
		target: target(B), priorProjection: reaffirmedProjection });
	const carriedProjection = buildProjection({ candidate: carried, target: target(B),
		checkIdentity: checkIdentity(B), summaryCommentId: 101 });
	const resolve = (priorProjections = []) => foldReview({ output: { new_findings: [],
		prior_issue_evaluations: [{ stable_id: "OR-1", result: "resolved_on_target",
			evidence: "The write is claimed fixed.", finding: modelFinding() }] },
		target: target(B), priorProjection: carriedProjection, priorProjections });
	assert.throws(() => resolve(), (error) => error.code === "same_head_resolution_requires_challenge");
	assert.throws(() => resolve([{ comment_id: 99, projection: first },
		{ comment_id: 100, projection: reaffirmedProjection },
		{ comment_id: 101, projection: carriedProjection }]),
		(error) => error.code === "same_head_resolution_requires_challenge");
});

test("pre-existing P2 is advisory follow-up; pre-existing P1 requires an owner", () => {
	const p2 = candidate(modelFinding({ attribution: "pre_existing", severity: "P2", reachability: "compound_path",
		likelihood: "low", recoverability: "routine" }));
	assert.equal(p2.open_findings[0].disposition, "FOLLOW_UP");
	assert.equal(settlement(p2.open_findings).conclusion, "pass");
	const p1 = candidate(modelFinding({ attribution: "pre_existing" }));
	assert.equal(p1.open_findings[0].disposition, "AUTHOR_DECISION");
	assert.equal(settlement(p1.open_findings).conclusion, "block");
});

test("authenticated DEFER_FOLLOW_UP decision settles a reachable P1", () => {
	const first = published();
	const decision = { stable_id: "OR-1", kind: "DEFER_FOLLOW_UP", invariant: "Track this bug.",
		scope: "This PR", evidence: "Independent issue", tracker: "ENG-123",
		owner_or_triage: "the sample owner", decision_head_sha: A, comment_id: 50, actor_login: "sample-maintainer" };
	const second = foldReview({ output: { new_findings: [], prior_issue_evaluations: [{ stable_id: "OR-1",
		result: "still_open", finding: modelFinding() }] }, target: target(B), priorProjection: first,
		humanDecisions: [decision] });
	assert.equal(second.open_findings[0].disposition, "FOLLOW_UP");
	assert.equal(second.open_findings[0].decision_ref, "github-comment:50");
	assert.equal(settlement(second.open_findings).conclusion, "pass");
	const projection = buildProjection({ candidate: second, target: target(B), checkIdentity: checkIdentity(B),
		summaryCommentId: 100, humanDecisions: [decision] });
	assert.equal(projection.conclusion, "pass");
});

test("missing evaluation does not silently apply a new deferral", () => {
	const first = published();
	const decision = { stable_id: "OR-1", kind: "DEFER_FOLLOW_UP", invariant: "Track request loss.",
		scope: "This PR", evidence: "Independent issue", tracker: "ENG-123", owner_or_triage: "the sample owner",
		decision_head_sha: A, comment_id: 50, actor_login: "sample-maintainer" };
	const folded = foldReview({ output: { new_findings: [], prior_issue_evaluations: [] },
		target: target(B), priorProjection: first, humanDecisions: [decision] });
	assert.equal(folded.open_findings[0].disposition, "FIX_IN_PR");
	assert.equal(folded.open_findings[0].decision_ref, null);
	assert.equal(settlement(folded.open_findings).conclusion, "block");
});

test("challenge-backed withdrawal closes once and retains a closed snapshot", () => {
	const first = published();
	const challenge = { stable_id: "OR-1", evidence: "Baseline disproves this", challenge_head_sha: A,
		comment_id: 51, actor_login: "sample-maintainer" };
	const second = foldReview({ output: { new_findings: [], prior_issue_evaluations: [{ stable_id: "OR-1",
		result: "withdrawn_as_unsupported", challenge_ref: "github-comment:51", evidence: "Baseline has the row.",
		finding: modelFinding() }] }, target: target(B), priorProjection: first, evidenceChallenges: [challenge] });
	assert.equal(second.open_findings.length, 0);
	assert.equal(second.closed_findings.length, 1);
	assert.deepEqual(second.consumed_evidence_challenge_refs, ["github-comment:51"]);
});

test("conflicting challenge references leave the authenticated challenge unconsumed", () => {
	const prior = published();
	const challenge = { stable_id: "OR-1", evidence: "The report needs a second look.",
		challenge_head_sha: A, comment_id: 51, actor_login: "sample-maintainer" };
	const folded = foldReview({ output: { new_findings: [], prior_issue_evaluations: [
		{ stable_id: "OR-1", result: "still_open", finding: modelFinding() },
		{ stable_id: "OR-1", result: "still_open", challenge_ref: "github-comment:51",
			finding: modelFinding({ severity: "P0" }) },
	] }, target: target(B), priorProjection: prior, evidenceChallenges: [challenge] });
	assert.equal(folded.open_findings[0].severity, prior.open_findings[0].severity);
	assert.equal(folded.open_findings[0].disposition, "AUTHOR_DECISION");
	assert.deepEqual(folded.consumed_evidence_challenge_refs, []);
	assert.equal(settlement(folded.open_findings).conclusion, "block");
});

test("duplicate evaluations warn and renamed prior findings cannot erase a ledger record", () => {
	const first = published();
	const evaluation = { stable_id: "OR-1", result: "still_open", finding: modelFinding() };
	const duplicate = foldReview({ output: { new_findings: [], prior_issue_evaluations: [evaluation, evaluation] },
		target: target(B), priorProjection: first });
	assert.equal(duplicate.open_findings.length, 1);
	assert.match(duplicate.warnings.join("\n"), /duplicate prior evaluation dropped/);
	const renamed = foldReview({ output: { new_findings: [], prior_issue_evaluations: [
		{ ...evaluation, finding: modelFinding({ stable_id: "OTHER" }) }] },
		target: target(B), priorProjection: first });
	assert.equal(renamed.open_findings[0].stable_id, "OR-1");
	assert.equal(settlement(renamed.open_findings).conclusion, "block");
});

test("a later design decision reopens a closed finding with its frozen scenario", () => {
	const first = published();
	const closed = foldReview({ output: { new_findings: [], prior_issue_evaluations: [{ stable_id: "OR-1",
		result: "resolved_on_target", evidence: "The repaired write persists the row.", finding: modelFinding() }] },
		target: target(B), priorProjection: first });
	const secondProjection = buildProjection({ candidate: closed, target: target(B), checkIdentity: checkIdentity(B),
		summaryCommentId: 100 });
	const decision = { stable_id: "OR-1", kind: "NARROW_BEHAVIOR", invariant: "Preserve request writes.",
		scope: "This PR", evidence: null, tracker: null, owner_or_triage: null,
		decision_head_sha: B, comment_id: 101, actor_login: "sample-maintainer" };
	const reopened = foldReview({ output: { new_findings: [], prior_issue_evaluations: [] }, target: target(B),
		priorProjection: secondProjection, humanDecisions: [decision] });
	assert.equal(reopened.open_findings[0].stable_id, "OR-1");
	assert.equal(reopened.open_findings[0].failure_scenario, first.open_findings[0].failure_scenario);
	assert.equal(reopened.open_findings[0].disposition, "FIX_IN_PR");
	assert.equal(reopened.closed_findings.length, 0);
});

test("deferred risk expansion restores an owner decision without losing the finding", () => {
	const first = published(modelFinding({ severity: "P2", reachability: "compound_path", likelihood: "low",
		recoverability: "routine", disposition: "FOLLOW_UP", autonomous_eligibility: "NO" }));
	const decision = { stable_id: "OR-1", kind: "DEFER_FOLLOW_UP", invariant: "Track this bug.",
		scope: "This PR", evidence: "Independent issue", tracker: "ENG-123", owner_or_triage: "the sample owner",
		decision_head_sha: A, comment_id: 50, actor_login: "sample-maintainer" };
	const next = foldReview({ output: { new_findings: [], prior_issue_evaluations: [{ stable_id: "OR-1",
		result: "still_open", finding: modelFinding({ severity: "P1" }) }] },
		target: target(B), priorProjection: first, humanDecisions: [decision] });
	assert.equal(next.open_findings[0].disposition, "AUTHOR_DECISION");
	assert.equal(next.open_findings[0].decision_ref, "github-comment:50");
	assert.equal(settlement(next.open_findings).conclusion, "block");
});

test("duplicate deferred reassessments invalidate approval for likelihood and recoverability conflicts", () => {
	const first = published();
	const decision = { stable_id: "OR-1", kind: "DEFER_FOLLOW_UP", invariant: "Track this bug.",
		scope: "This PR", evidence: "Independent issue", tracker: "ENG-123", owner_or_triage: "the sample owner",
		decision_head_sha: A, comment_id: 50, actor_login: "sample-maintainer" };
	const deferred = foldReview({ output: { new_findings: [], prior_issue_evaluations: [
		{ stable_id: "OR-1", result: "still_open", finding: modelFinding() },
	] }, target: target(B), priorProjection: first, humanDecisions: [decision] });
	const priorProjection = buildProjection({ candidate: deferred, target: target(B),
		checkIdentity: checkIdentity(B), summaryCommentId: 100, humanDecisions: [decision] });
	for (const [riskField, worstValue] of [["likelihood", "high"], ["recoverability", "irreversible"]]) {
		const folded = foldReview({ output: { new_findings: [], prior_issue_evaluations: [
			{ stable_id: "OR-1", result: "still_open", finding: modelFinding({
				reachability: "compound_path", [riskField]: worstValue, evidence: `Expanded ${riskField}.`,
			}) },
			{ stable_id: "OR-1", result: "still_open", finding: modelFinding({ evidence: "Normal path remains." }) },
		] }, target: target(A), priorProjection, humanDecisions: [decision] });
		assert.equal(folded.open_findings[0][riskField], priorProjection.open_findings[0][riskField]);
		assert.equal(folded.open_findings[0].disposition, "AUTHOR_DECISION");
		assert.equal(folded.open_findings[0].decision_ref, "github-comment:50");
		assert.match(folded.warnings.join("\n"), /reconciliation conflict on OR-1: 2 evaluations disagreed; kept prior record as an owner decision/);
		assert.equal(buildProjection({ candidate: folded, target: target(A),
			checkIdentity: checkIdentity(A), summaryCommentId: 101, humanDecisions: [decision] }).conclusion,
			"block");
	}
});

test("conflicting consequence evaluations invalidate an approved deferral", () => {
	const baseline = modelFinding({ severity: "P0", reachability: "normal_path",
		likely_consequence: "A normal request is lost.",
		worst_credible_consequence: "A normal request is lost." });
	const decision = { stable_id: "OR-1", kind: "DEFER_FOLLOW_UP", invariant: "Track this bug.",
		scope: "This PR", evidence: "Independent issue", tracker: "ENG-123", owner_or_triage: "the sample owner",
		decision_head_sha: A, comment_id: 50, actor_login: "sample-maintainer" };
	const deferred = foldReview({ output: { new_findings: [], prior_issue_evaluations: [
		{ stable_id: "OR-1", result: "still_open", finding: baseline },
	] }, target: target(B), priorProjection: published(baseline), humanDecisions: [decision] });
	const priorProjection = buildProjection({ candidate: deferred, target: target(B),
		checkIdentity: checkIdentity(B), summaryCommentId: 100, humanDecisions: [decision] });
	for (const field of ["likely_consequence", "worst_credible_consequence"]) {
		const folded = foldReview({ output: { new_findings: [], prior_issue_evaluations: [
			{ stable_id: "OR-1", result: "still_open", finding: modelFinding({ severity: "P1", [field]: null }) },
			{ stable_id: "OR-1", result: "still_open", finding: modelFinding({ severity: "P0",
				reachability: "theoretical", [field]: baseline[field] }) },
			{ stable_id: "OR-1", result: "still_open", finding: modelFinding({ severity: "P0",
				[field]: "Permanent request data loss." }) },
		] }, target: target(A), priorProjection, humanDecisions: [decision] });
		assert.equal(folded.open_findings[0][field], baseline[field]);
		assert.equal(folded.open_findings[0].disposition, "AUTHOR_DECISION");
		assert.equal(folded.open_findings[0].decision_ref, "github-comment:50");
		assert.equal(buildProjection({ candidate: folded, target: target(A),
			checkIdentity: checkIdentity(A), summaryCommentId: 101,
			humanDecisions: [decision] }).conclusion, "block");
		assert.match(folded.warnings.join("\n"), /reconciliation conflict on OR-1: 3 evaluations disagreed; kept prior record as an owner decision/);
	}
});

test("a conflict invalidates an advisory deferral without blocking on its advisory risk", () => {
	const baseline = modelFinding({ severity: "P2", reachability: "compound_path",
		likelihood: "low", recoverability: "routine", attribution: "introduced" });
	const decision = { stable_id: "OR-1", kind: "DEFER_FOLLOW_UP", invariant: "Track this bug.",
		scope: "This PR", evidence: "Independent issue", tracker: "ENG-123", owner_or_triage: "the sample owner",
		decision_head_sha: A, comment_id: 50, actor_login: "sample-maintainer" };
	const deferred = foldReview({ output: { new_findings: [], prior_issue_evaluations: [
		{ stable_id: "OR-1", result: "still_open", finding: baseline },
	] }, target: target(B), priorProjection: published(baseline), humanDecisions: [decision] });
	const priorProjection = buildProjection({ candidate: deferred, target: target(B),
		checkIdentity: checkIdentity(B), summaryCommentId: 100, humanDecisions: [decision] });
	assert.equal(priorProjection.conclusion, "pass");
	const conflict = foldReview({ output: { new_findings: [], prior_issue_evaluations: [
		{ stable_id: "OR-1", result: "still_open", finding: baseline },
		{ stable_id: "OR-1", result: "still_open", finding: modelFinding({ ...baseline,
			risk_rationale: "The same risk with different reasoning." }) },
	] }, target: target(A), priorProjection, humanDecisions: [decision] });
	assert.equal(conflict.open_findings[0].severity, "P2");
	assert.equal(conflict.open_findings[0].disposition, "AUTHOR_DECISION");
	assert.equal(conflict.open_findings[0].decision_ref, "github-comment:50");
	const conflictProjection = buildProjection({ candidate: conflict, target: target(A),
		checkIdentity: checkIdentity(A), summaryCommentId: 101, humanDecisions: [decision] });
	assert.equal(conflictProjection.conclusion, "pass");
	const later = foldReview({ output: { new_findings: [], prior_issue_evaluations: [
		{ stable_id: "OR-1", result: "still_open", finding: baseline },
	] }, target: target(A), priorProjection: conflictProjection, humanDecisions: [decision] });
	assert.equal(later.open_findings[0].disposition, "AUTHOR_DECISION");
	assert.equal(settlement(later.open_findings).conclusion, "pass");
});

test("malformed duplicate deferred risk cannot reapply an old deferral", () => {
	const baseline = modelFinding({ likelihood: "medium", recoverability: "unknown", proof_strength: "speculative" });
	const decision = { stable_id: "OR-1", kind: "DEFER_FOLLOW_UP", invariant: "Track this bug.",
		scope: "This PR", evidence: "Independent issue", tracker: "ENG-123", owner_or_triage: "the sample owner",
		decision_head_sha: A, comment_id: 50, actor_login: "sample-maintainer" };
	const deferred = foldReview({ output: { new_findings: [], prior_issue_evaluations: [
		{ stable_id: "OR-1", result: "still_open", finding: baseline },
	] }, target: target(B), priorProjection: published(baseline), humanDecisions: [decision] });
	const priorProjection = buildProjection({ candidate: deferred, target: target(B),
		checkIdentity: checkIdentity(B), summaryCommentId: 100, humanDecisions: [decision] });
	const folded = foldReview({ output: { new_findings: [], prior_issue_evaluations: [
		{ stable_id: "OR-1", result: "still_open", finding: baseline },
		{ stable_id: "OR-1", result: "still_open", finding: modelFinding({
			likelihood: "medium", recoverability: "irreversible", proof_strength: "speculative",
			affected_lifecycle_planes: [""],
		}) },
	] }, target: target(A), priorProjection, humanDecisions: [decision] });
	assert.equal(folded.open_findings[0].disposition, "AUTHOR_DECISION");
	assert.equal(folded.open_findings[0].recoverability, priorProjection.open_findings[0].recoverability);
	assert.equal(buildProjection({ candidate: folded, target: target(A),
		checkIdentity: checkIdentity(A), summaryCommentId: 101, humanDecisions: [decision] }).conclusion, "block");
});

test("a malformed conflicting P0 reassessment retains the prior blocker", () => {
	const prior = published();
	const folded = foldReview({ output: { new_findings: [], prior_issue_evaluations: [
		{ stable_id: "OR-1", result: "still_open", finding: modelFinding() },
		{ stable_id: "OR-1", result: "still_open", finding: modelFinding({
			severity: "P0", disposition: "AUTHOR_DECISION", autonomous_eligibility: "YES",
		}) },
	] }, target: target(B), priorProjection: prior });
	assert.equal(folded.open_findings[0].severity, prior.open_findings[0].severity);
	assert.equal(folded.open_findings[0].autonomous_eligibility, "NO");
	assert.equal(buildProjection({ candidate: folded, target: target(B),
		checkIdentity: checkIdentity(B), summaryCommentId: 100 }).conclusion, "block");
});

test("a conflict raised to a reachable P0 keeps the likelihood the model reported", () => {
	const folded = foldReview({ output: { new_findings: [], prior_issue_evaluations: [
		{ stable_id: "OR-1", result: "still_open", finding: modelFinding({ severity: "P2" }) },
		{ stable_id: "OR-1", result: "still_open", finding: modelFinding({ severity: "P0", likelihood: "low" }) },
	] }, target: target(B), priorProjection: published(modelFinding({ severity: "P2" })) });
	assert.deepEqual([folded.open_findings[0].severity, folded.open_findings[0].likelihood], ["P0", "low"]);
	assert.equal(settlement(folded.open_findings).conclusion, "block");
});

test("an advisory finding recovered from an unknown evaluation survives the new-finding cap", () => {
	const blockers = Array.from({ length: 25 }, (_, index) => modelFinding({ stable_id: `OR-${index + 1}` }));
	const folded = foldReview({ output: { new_findings: blockers, prior_issue_evaluations: [
		{ stable_id: "OR-26", result: "still_open", finding: modelFinding({ stable_id: "OR-26", likelihood: "low" }) },
	] }, target: target(B), priorProjection: null });
	assert.equal(folded.open_findings.length, 26);
	assert.ok(folded.open_findings.some((finding) => finding.stable_id === "OR-26"));
});

test("a conflicting reassessment with an inconsistent nested ID retains the prior blocker", () => {
	const prior = published();
	const folded = foldReview({ output: { new_findings: [], prior_issue_evaluations: [
		{ stable_id: "OR-1", result: "still_open", finding: modelFinding() },
		{ stable_id: "OR-1", result: "still_open", finding: modelFinding({
			stable_id: "OTHER", severity: "P0",
		}) },
	] }, target: target(B), priorProjection: prior });
	assert.equal(folded.open_findings[0].stable_id, "OR-1");
	assert.equal(folded.open_findings[0].severity, prior.open_findings[0].severity);
	assert.equal(buildProjection({ candidate: folded, target: target(B),
		checkIdentity: checkIdentity(B), summaryCommentId: 100 }).conclusion, "block");
});

test("v4 reader rejects tampered closure and decision references after rehashing", () => {
	const first = published();
	const second = foldReview({ output: { new_findings: [], prior_issue_evaluations: [{ stable_id: "OR-1",
		result: "resolved_on_target", evidence: "Fixed on target.", finding: modelFinding() }] },
		target: target(B), priorProjection: first });
	const projection = buildProjection({ candidate: second, target: target(B), checkIdentity: checkIdentity(B),
		summaryCommentId: 100 });
	const { hashCanonical } = require("../engine/ledger/projection.cjs");
	const mutate = (edit) => {
		const copy = structuredClone(projection);
		edit(copy);
		const { projection_sha256, ...body } = copy;
		copy.projection_sha256 = hashCanonical(body);
		return copy;
	};
	const { validateProjection } = require("../engine/ledger/projection.cjs");
	assert.throws(() => validateProjection(mutate((copy) => { copy.closed_findings[0].closure.evidence = "Other"; })),
		/Closing evaluation/);
	assert.throws(() => validateProjection(mutate((copy) => { copy.closed_findings[0].finding.decision_ref = "github-comment:404"; })),
		/canonical closed finding record/);
});

// Decision gpt-6-3-astra-floor-high: a normal-path P1 of low likelihood no longer blocks.
test("a projection settled under edge-case-gate still verifies on read, but cannot be published", () => {
	const { ContractError, hashCanonical, validateProjection } = require("../engine/ledger/projection.cjs");
	const folded = foldReview({ output: { new_findings: [modelFinding({ likelihood: "low" }),
		modelFinding({ stable_id: "OR-2", reachability: "compound_path", likelihood: "low" })], prior_issue_evaluations: [] },
		target: target() });
	const current = buildProjection({ candidate: folded, target: target(), checkIdentity: checkIdentity(), summaryCommentId: 99 });
	assert.equal(current.conclusion, "pass");
	// edge-case-gate blocked the normal-path P1 at any likelihood, and the compound-path P1 only at high or medium.
	const { projection_sha256: _hash, ...base } = current;
	const blockedBase = { ...base, conclusion: "block", watcher_action: "autonomous_batch", eligible_issue_ids: ["OR-1"] };
	const blocked = { ...blockedBase, projection_sha256: hashCanonical(blockedBase) };
	assert.equal(validateProjection(blocked, { existing: true }), blocked);
	assert.throws(() => validateProjection(blocked), ContractError);
});

test("local settlement keeps prior findings when the model emits no new findings", () => {
	const { buildLocalSettlement } = require("../engine/local-settlement.cjs");
	const priorProjection = published();
	const result = buildLocalSettlement({ output: { review_markdown: "## Verdict: OK\nNo new findings.",
		state: { last_reviewed_head_sha: B }, new_findings: [], prior_issue_evaluations: [], inline_comments: [] },
		patch: "", priorProjection });
	assert.equal(result.mergeGate.status, "BLOCK");
	assert.equal(result.ledger.open_findings[0].stable_id, "OR-1");
});

// Decision gpt-6-3-astra-floor-high: only blocking findings get inline threads; the summary
// lists advisory findings, then nits collapsed, and the ledger keeps every finding.
test("local settlement threads only blockers and collapses nits in the summary", () => {
	const { buildLocalSettlement } = require("../engine/local-settlement.cjs");
	const findings = [
		modelFinding({ stable_id: "OR-1", title: "Blocks", where: "src/a.ts:1" }),
		modelFinding({ stable_id: "OR-2", severity: "P2", likelihood: "medium", title: "Advisory P2", where: "src/a.ts:2" }),
		modelFinding({ stable_id: "OR-3", likelihood: "low", title: "Unlikely P1", where: "src/a.ts:3" }),
		modelFinding({ stable_id: "OR-4", severity: "P2", likelihood: "unknown", title: "Unknown P2", where: "src/a.ts:4" }),
		modelFinding({ stable_id: "OR-5", reachability: "theoretical", title: "Theoretical P1", where: "src/a.ts:5" }),
	];
	const result = buildLocalSettlement({ output: {
		review_markdown: "## Verdict: BLOCK\n\n### Findings\n- The model's own list.\n\n### Risks Not Raised\n- None.",
		state: { last_reviewed_head_sha: B }, new_findings: findings, prior_issue_evaluations: [],
		inline_comments: findings.map((finding, index) => ({ issue_id: finding.stable_id, file: "src/a.ts", line: index + 1,
			start_line: null, title: finding.title, body: "Why.", category: "correctness", suggestion: null })) },
		patch: "diff --git a/src/a.ts b/src/a.ts\n+++ b/src/a.ts\n@@ -0,0 +1,5 @@\n+1\n+2\n+3\n+4\n+5\n" });
	assert.deepEqual(result.mergeGate.blockingIssueIds, ["OR-1"]);
	assert.deepEqual(result.inline.comments.map((comment) => comment.line), [1]);
	assert.equal(result.ledger.open_findings.length, 5);
	assert.equal(result.reviewMarkdown, [
		"## Verdict: BLOCK", "", "### Findings", "",
		"**Blocks merge (1)**", "- **P1 OR-1: Blocks** — A normal request is lost. (src/a.ts:1)", "",
		"**Advisory (2)**", "- **P2 OR-2: Advisory P2** — A normal request is lost. (src/a.ts:2)",
		"- **P1 OR-3: Unlikely P1** — A normal request is lost. (src/a.ts:3)", "",
		"<details>", "<summary>Nits and uncommon cases (optional)</summary>", "",
		"- P2 OR-4: Unknown P2 (src/a.ts:4)", "- P1 OR-5: Theoretical P1 (src/a.ts:5)", "", "</details>", "",
		"### Risks Not Raised", "- None.",
	].join("\n"));
});

// Decision converge-after-block: a deferral survives later pushes unless its cited code changes.
test("a deferral survives an unrelated push and reopens when its cited code changes", () => {
	const defer = { stable_id: "OR-1", kind: "DEFER_FOLLOW_UP", invariant: "Track it", scope: "This PR",
		evidence: "Issue exists", tracker: "ENG-1", owner_or_triage: "the sample owner", decision_head_sha: A,
		comment_id: 50, actor_login: "sample-maintainer" };
	const deferred = foldReview({ output: { new_findings: [], prior_issue_evaluations: [{ stable_id: "OR-1",
		result: "still_open", finding: modelFinding() }] }, target: target(), priorProjection: published(), humanDecisions: [defer] });
	const deferredProjection = buildProjection({ candidate: deferred, target: target(), checkIdentity: checkIdentity(),
		summaryCommentId: 100, humanDecisions: [defer] });
	assert.equal(deferredProjection.conclusion, "pass");
	// The model rewords and re-rates the finding on the pushed head, as it does on every review.
	const push = (changedPaths, where = "src/request.ts:10") => foldReview({ output: { new_findings: [], prior_issue_evaluations: [{
		stable_id: "OR-1", result: "still_open",
		finding: modelFinding({ likelihood: "high", likely_consequence: "Requests fail on retry." }) }] },
		target: target(B), priorProjection: { ...deferredProjection, open_findings: deferredProjection.open_findings.map((finding) =>
			({ ...finding, where })) }, humanDecisions: [defer], changedPaths,
		knownPaths: ["src/request.ts", "request.ts", "src/other.ts", "src/my file.ts", "file.ts", "src/naïve.ts", "ve.ts",
			"src/index.ts", "index.ts"] });
	const unrelated = push(["src/other.ts", "docs/guide.md"]);
	assert.equal(unrelated.open_findings[0].disposition, "FOLLOW_UP");
	assert.equal(settlement(unrelated.open_findings).conclusion, "pass");
	const touched = push(["src/request.ts"]);
	assert.equal(touched.open_findings[0].disposition, "AUTHOR_DECISION");
	assert.equal(touched.open_findings[0].decision_ref, "github-comment:50");
	assert.match(touched.warnings.join("\n"), /OR-1: deferral reopened/);
	assert.equal(settlement(touched.open_findings).conclusion, "block");
	// Review finding 5 and the convergence check: cited paths resolve to whole repository files.
	assert.equal(push(["request.ts"]).open_findings[0].disposition, "FOLLOW_UP");
	assert.equal(push(["file.ts"], "src/my file.ts:42").open_findings[0].disposition, "FOLLOW_UP");
	assert.equal(push(["src/my file.ts"], "src/my file.ts:42").open_findings[0].disposition, "AUTHOR_DECISION");
	assert.equal(push(["ve.ts"], "src/naïve.ts:42").open_findings[0].disposition, "FOLLOW_UP");
	assert.equal(push(["src/request.ts"], "/workspace/src/request.ts:10").open_findings[0].disposition, "AUTHOR_DECISION");
	assert.equal(push(["index.ts"], "/workspace/src/index.ts:3").open_findings[0].disposition, "FOLLOW_UP");
	assert.equal(push(["src/index.ts"], "/workspace/src/index.ts:3").open_findings[0].disposition, "AUTHOR_DECISION");
	// A location that resolves to no file fails safe: the deferral reopens.
	assert.equal(push(["src/other.ts"], "/workspace/src/missing.ts:3").open_findings[0].disposition, "AUTHOR_DECISION");
	// Independent review finding 3: a changed file anywhere in the location reopens the deferral.
	assert.equal(push(["src/request.ts"], "src/request.ts and src/other.ts:3").open_findings[0].disposition, "AUTHOR_DECISION");
	assert.equal(push(["src/index.ts"], "src/request.ts and src/other.ts:3").open_findings[0].disposition, "FOLLOW_UP");
});

// Review finding 4: a deferral made on the current head postdates the change since the prior projection.
test("a fresh deferral on the current head survives the change that preceded it and later reruns", () => {
	const defer = { stable_id: "OR-1", kind: "DEFER_FOLLOW_UP", invariant: "Track it", scope: "This PR",
		evidence: "Issue exists", tracker: "ENG-1", owner_or_triage: "the sample owner", decision_head_sha: B,
		comment_id: 50, actor_login: "sample-maintainer" };
	const evaluation = { stable_id: "OR-1", result: "still_open", finding: modelFinding() };
	const fresh = foldReview({ output: { new_findings: [], prior_issue_evaluations: [evaluation] }, target: target(B),
		priorProjection: published(), humanDecisions: [defer], changedPaths: ["src/request.ts"] });
	assert.equal(fresh.open_findings[0].disposition, "FOLLOW_UP");
	const freshProjection = buildProjection({ candidate: fresh, target: target(B), checkIdentity: checkIdentity(B),
		summaryCommentId: 100, humanDecisions: [defer] });
	const rerun = foldReview({ output: { new_findings: [], prior_issue_evaluations: [evaluation] }, target: target(B),
		priorProjection: freshProjection, humanDecisions: [defer] });
	assert.equal(rerun.open_findings[0].disposition, "FOLLOW_UP");
	assert.equal(settlement(rerun.open_findings).conclusion, "pass");
});

test("the publisher's changed paths run from the prior projection's head, or the merge base when it is gone", (t) => {
	const { execFileSync } = require("node:child_process");
	const fs = require("node:fs");
	const os = require("node:os");
	const path = require("node:path");
	const { changedSinceProjection } = require("../engine/index.cjs");
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "open-review-changed-"));
	t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
	const git = (...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
	const commit = (file) => {
		fs.writeFileSync(path.join(cwd, file), `${file}\n`);
		git("add", "-A");
		git("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-qm", file);
		return git("rev-parse", "HEAD");
	};
	git("init", "-q");
	const mergeBase = commit("base.ts");
	const reviewed = commit("a.ts");
	const head = commit("b.ts");
	const at = (priorHead) => changedSinceProjection({ cwd, target: { head_sha: head, merge_base_sha: mergeBase },
		priorProjection: priorHead && { review_target: { head_sha: priorHead } } });
	// The head's files are listed even when nothing changed since the prior projection.
	const unchanged = { changedPaths: [], knownPaths: ["a.ts", "b.ts", "base.ts"] };
	assert.deepEqual(at(null), unchanged);
	assert.deepEqual(at(head), unchanged);
	assert.deepEqual(at(reviewed), { changedPaths: ["b.ts"], knownPaths: ["a.ts", "b.ts", "base.ts"] });
	// Convergence check: `--since` an ancestor after settling this head is an incremental review with
	// nothing changed; a finding on an existing file is advisory, an unresolved location still gates.
	const { outsideChangedFiles } = require("../engine/ledger/projection.cjs");
	const scoped = (where) => outsideChangedFiles({ new_findings: [{ stable_id: "OR-9", where }], open_findings: [] },
		at(head).changedPaths, at(head).knownPaths).outside.length;
	assert.equal(scoped("a.ts:3"), 1);
	assert.equal(scoped("Location unavailable; inspect review evidence."), 0);
	assert.deepEqual(at("f".repeat(40)).changedPaths, ["a.ts", "b.ts"]);
	// A merge that restored the prior head's a.ts over a base-branch fix: the scope names it, the heads' diff doesn't.
	const restored = changedSinceProjection({ cwd, target: { head_sha: head, merge_base_sha: mergeBase },
		priorProjection: { review_target: { head_sha: reviewed } }, scopeFiles: ["a.ts", "b.ts"] });
	assert.deepEqual(restored.changedPaths, ["b.ts", "a.ts"]);
	assert.equal(outsideChangedFiles({ new_findings: [{ stable_id: "OR-9", where: "a.ts:3" }], open_findings: [] },
		restored.changedPaths, restored.knownPaths).outside.length, 0);
});

test("a later design decision revokes a deferred P1 even without an evaluation", () => {
	const first = published();
	const defer = { stable_id: "OR-1", kind: "DEFER_FOLLOW_UP", invariant: "Track it", scope: "This PR",
		evidence: "Issue exists", tracker: "ENG-1", owner_or_triage: "the sample owner", decision_head_sha: A,
		comment_id: 50, actor_login: "sample-maintainer" };
	const second = foldReview({ output: { new_findings: [], prior_issue_evaluations: [{ stable_id: "OR-1",
		result: "still_open", finding: modelFinding() }] }, target: target(B), priorProjection: first, humanDecisions: [defer] });
	const deferred = buildProjection({ candidate: second, target: target(B), checkIdentity: checkIdentity(B),
		summaryCommentId: 100, humanDecisions: [defer] });
	const redesign = { ...defer, kind: "REDESIGN_IN_PR", comment_id: 51, evidence: null, tracker: null,
		owner_or_triage: null };
	const carried = foldReview({ output: { new_findings: [], prior_issue_evaluations: [] }, target: target(B),
		priorProjection: deferred, humanDecisions: [defer, redesign] });
	assert.equal(carried.open_findings[0].disposition, "FIX_IN_PR");
	assert.equal(carried.open_findings[0].decision_ref, "github-comment:51");
	assert.equal(settlement(carried.open_findings).conclusion, "block");
});

test("expanded deferred risk remains blocking on two later rounds", () => {
	const first = published();
	const defer = { stable_id: "OR-1", kind: "DEFER_FOLLOW_UP", invariant: "Track it", scope: "This PR",
		evidence: "Issue exists", tracker: "ENG-1", owner_or_triage: "the sample owner", decision_head_sha: A,
		comment_id: 50, actor_login: "sample-maintainer" };
	const settled = foldReview({ output: { new_findings: [], prior_issue_evaluations: [{ stable_id: "OR-1",
		result: "still_open", finding: modelFinding() }] }, target: target(B), priorProjection: first, humanDecisions: [defer] });
	const projection = buildProjection({ candidate: settled, target: target(B), checkIdentity: checkIdentity(B),
		summaryCommentId: 100, humanDecisions: [defer] });
	const expanded = modelFinding({ severity: "P0", likely_consequence: "Permanent data loss." });
	const next = foldReview({ output: { new_findings: [], prior_issue_evaluations: [{ stable_id: "OR-1",
		result: "still_open", finding: expanded }] }, target: target(A), priorProjection: projection, humanDecisions: [defer] });
	const nextProjection = buildProjection({ candidate: next, target: target(A), checkIdentity: checkIdentity(A),
		summaryCommentId: 101, humanDecisions: [defer] });
	const again = foldReview({ output: { new_findings: [], prior_issue_evaluations: [{ stable_id: "OR-1",
		result: "still_open", finding: expanded }] }, target: target(A), priorProjection: nextProjection, humanDecisions: [defer] });
	assert.equal(next.open_findings[0].disposition, "AUTHOR_DECISION");
	assert.equal(again.open_findings[0].disposition, "AUTHOR_DECISION");
	assert.equal(settlement(again.open_findings).conclusion, "block");
});

test("an owner-reopened finding accepts its explicit evaluation", () => {
	const first = published();
	const closed = foldReview({ output: { new_findings: [], prior_issue_evaluations: [{ stable_id: "OR-1",
		result: "resolved_on_target", evidence: "Fixed", finding: modelFinding() }] }, target: target(B), priorProjection: first });
	const projection = buildProjection({ candidate: closed, target: target(B), checkIdentity: checkIdentity(B), summaryCommentId: 100 });
	const decision = { stable_id: "OR-1", kind: "REDESIGN_IN_PR", invariant: "Preserve requests",
		scope: "This PR", evidence: null, tracker: null, owner_or_triage: null, decision_head_sha: B,
		comment_id: 101, actor_login: "sample-maintainer" };
	const contextFinding = prepareReviewPriorProjection(projection, [decision]).open_findings[0];
	assert.equal(contextFinding.stable_id, "OR-1");
	assert.equal(contextFinding.disposition, "FIX_IN_PR");
	assert.equal(contextFinding.decision_ref, "github-comment:101");
	const result = foldReview({ output: { new_findings: [], prior_issue_evaluations: [{ stable_id: "OR-1",
		result: "still_open", finding: modelFinding() }] }, target: target(B), priorProjection: projection,
		humanDecisions: [decision] });
	assert.equal(result.open_findings[0].decision_ref, "github-comment:101");
});

test("a deferral reopening a closed finding needs an evaluation before it can pass", () => {
	const first = published();
	const closed = foldReview({ output: { new_findings: [], prior_issue_evaluations: [{ stable_id: "OR-1",
		result: "resolved_on_target", evidence: "Fixed", finding: modelFinding() }] }, target: target(B), priorProjection: first });
	const projection = buildProjection({ candidate: closed, target: target(B), checkIdentity: checkIdentity(B), summaryCommentId: 100 });
	const decision = { stable_id: "OR-1", kind: "DEFER_FOLLOW_UP", invariant: "Track it",
		scope: "This PR", evidence: "Issue exists", tracker: "ENG-1", owner_or_triage: "the sample owner",
		decision_head_sha: B, comment_id: 101, actor_login: "sample-maintainer" };
	const prepared = prepareReviewPriorProjection(projection, [decision]);
	// The moved source prepares the canonical proposal; only an evaluation may settle it.
	assert.equal(prepared.open_findings[0].disposition, "FOLLOW_UP");
	const result = foldReview({ output: { new_findings: [], prior_issue_evaluations: [] }, target: target(B),
		priorProjection: projection, humanDecisions: [decision] });
	assert.equal(result.open_findings[0].disposition, "AUTHOR_DECISION");
	assert.equal(settlement(result.open_findings).conclusion, "block");
});

test("same-head design decisions cannot close a P1 through resolved_on_target", () => {
	const prior = published();
	for (const kind of ["REDESIGN_IN_PR", "NARROW_BEHAVIOR", "EVOLVE_FRAMEWORK"]) {
		const decision = { stable_id: "OR-1", kind, invariant: "Preserve every request.",
			scope: "Current request path", evidence: null, tracker: null, owner_or_triage: null,
			decision_head_sha: A, comment_id: 105, actor_login: "sample-maintainer" };
		assert.throws(() => foldReview({
			output: { new_findings: [], prior_issue_evaluations: [{ stable_id: "OR-1",
				result: "resolved_on_target", evidence: "The proposed design solves this.", finding: modelFinding() }] },
			target: target(), priorProjection: prior, humanDecisions: [decision],
		}), (error) => error.code === "same_head_resolution_requires_challenge");
	}
});

test("a decision kept only as history resolves an earlier closure without being applied again", () => {
	const first = published();
	const decision = { stable_id: "OR-1", kind: "REJECT_FINDING", invariant: "Requests may be dropped here", scope: "Request module",
		evidence: "Owner reason", tracker: null, owner_or_triage: null, decision_head_sha: A, comment_id: 80, actor_login: "owner" };
	const rejected = foldReview({ output: { new_findings: [], prior_issue_evaluations: [{ stable_id: "OR-1", result: "superseded_by_human_decision",
		finding: first.open_findings[0], decision_ref: "github-comment:80", evidence: "The owner rejected it." }] },
	target: target(B), priorProjection: first, humanDecisions: [decision] });
	const second = buildProjection({ candidate: rejected, target: target(B), checkIdentity: checkIdentity(B), summaryCommentId: 99, humanDecisions: [decision] });
	// The decision's author is no longer allowlisted: the fold gets no decision, only the projection keeps it as history.
	const third = foldReview({ output: { new_findings: [], prior_issue_evaluations: [] }, target: target(A), priorProjection: second, humanDecisions: [] });
	assert.deepEqual(third.closed_findings.map(({ finding, closure }) => [finding.stable_id, closure.result]), [["OR-1", "superseded_by_human_decision"]]);
	assert.throws(() => buildProjection({ candidate: third, target: target(A), checkIdentity: { ...checkIdentity(A), workflow_run_id: "11" },
		summaryCommentId: 99, humanDecisions: [] }), /does not resolve to a retained decision/);
	const projection = buildProjection({ candidate: third, target: target(A), checkIdentity: { ...checkIdentity(A), workflow_run_id: "11" },
		summaryCommentId: 99, humanDecisions: [decision] });
	assert.deepEqual(projection.human_decisions.map(({ comment_id }) => comment_id), [80]);
});
