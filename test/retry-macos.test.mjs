import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const yaml = readFileSync(new URL("../.github/workflows/retry-macos.yml", import.meta.url), "utf8").replaceAll("\r\n", "\n");
const script = yaml.split("          script: |\n")[1];
assert.ok(script?.trim());
const handler = runInNewContext(`(async (github, context, core) => {\n${script}\n})`);

test("only the pinned default-branch handler has permission to rerun a job", () => {
	assert.match(yaml, /workflow_run:\n    workflows: \["Local Studio Use"\]\n    types: \[completed\]/);
	assert.match(yaml, /group: retry-macos-\$\{\{ github.event.workflow_run.id \}\}\n  cancel-in-progress: false/);
	assert.match(yaml, /github.run_attempt == 1 &&/);
	assert.match(yaml, /permissions: \{\}/);
	assert.match(yaml, /actions: write\n      checks: read\n      contents: read\n      pull-requests: read/);
	assert.equal(yaml.match(/uses:/g).length, 1);
	assert.match(yaml, /uses: actions\/github-script@[0-9a-f]{40}/);
	assert.doesNotMatch(yaml, /\brun:|secrets\./);
	assert.doesNotMatch(script, /\$\{\{/);
});

function fixture(event = "pull_request") {
	const owner = "Students-of-Local";
	const repo = "local-studio-use";
	const apiUrl = "https://api.github.com";
	const source = { full_name: owner + "/" + repo };
	const run = {
		id: 100, path: ".github/workflows/ci.yml", event, head_repository: source, head_sha: "abc",
		head_branch: event === "push" ? "main" : "topic", run_attempt: 1, conclusion: "failure", pull_requests: [],
	};
	if (event === "pull_request") run.pull_requests.push({number:10,base:{ref:"main"},head:{ref:"topic",sha:"abc"}});
	const mac = {
		id: 123, name: "CLI & Conformance (macos-15)", status: "completed", conclusion: "cancelled",
		labels: ["macos-15"], runner_id: 0, runner_name: "", steps: [], check_run_url: apiUrl + "/repos/" + source.full_name + "/check-runs/123",
	};
	const state = {
		run, mac,
		jobs: [mac, ...["ubuntu-24.04", "windows-latest"].map(os => ({ name: "CLI & Conformance (" + os + ")", labels:[os], status:"completed", conclusion: "success" }))],
		notes: [{ annotation_level: "failure", message: "The job was not acquired by Runner of type hosted even after multiple attempts" }],
		main: { commit: { sha: "abc" } },
		pr: {state:"open", base:{ref:"main"}, head:{ref:"topic",repo:source,sha:"abc"}},
		live: { ...run, status: "completed" },
		writes: [],
	};
	let lastRead;
	const github = { async request(route, params) {
		assert.equal(params.owner, owner);
		assert.equal(params.repo, repo);
		assert.match(route, /^(GET|POST) \/repos\/\{owner\}\/\{repo\}\//);
		const path = route.split("/{repo}/")[1];
		if (route.startsWith("POST")) {
			assert.equal(lastRead,"actions/runs/{run_id}");
			state.writes.push([path, params.job_id]);
			state.live.status = "queued";
			return {};
		}
		lastRead = path;
		if (path === "actions/runs/{run_id}/attempts/{attempt_number}/jobs") {
			assert.equal(params.run_id, 100);
			assert.equal(params.attempt_number, 1);
			return { data: { jobs: state.jobs, total_count: state.jobs.length } };
		}
		if (path === "check-runs/{check_run_id}/annotations") {
			assert.equal(params.check_run_id, 123);
			return { data: state.notes };
		}
		if (state.advance && (path === "pulls/{pull_number}" || path === "branches/{branch}")) state.live.run_attempt = 2;
		if (path === "branches/{branch}") {
			assert.equal(params.branch, "main");
			assert.equal(event, "push");
			return { data: state.main };
		}
		if (path === "pulls/{pull_number}") {
			assert.equal(event, "pull_request");
			assert.equal(params.pull_number, 10);
			return {data:state.pr};
		}
		assert.equal(path, "actions/runs/{run_id}");
		assert.equal(params.run_id, 100);
		if (state.error) throw state.error;
		return { data: { ...state.live } };
	}};
	state.trigger = () => handler(github, { repo: { owner, repo }, apiUrl, payload: { workflow_run: run } }, { info() {} });
	return state;
}

for (const event of ["pull_request", "push"]) {
	test(event + " requests the cancelled job once and ignores redelivery after queueing", async () => {
		const s = fixture(event);
		await s.trigger();
		await s.trigger();
		assert.deepEqual(s.writes, [["actions/jobs/{job_id}/rerun", 123]]);
	});
}

test("no rerun for unrelated failures, incomplete evidence, stale refs or a concurrent retry", async () => {
	for (const change of [
		s => { s.run.path = ".github/workflows/other.yml"; },
		s => { s.run.event = "workflow_dispatch"; },
		s => { s.run.conclusion = "cancelled"; },
		s => { s.run.run_attempt = 2; },
		s => { s.run.head_repository = { full_name: "fork/repo" }; },
		s => { s.jobs[1].conclusion = "failure"; },
		s => { s.jobs.pop(); },
		s => { s.mac.status = "in_progress"; },
		s => { s.run.pull_requests[0].head.ref = "other"; },
		s => { s.pr.head.ref = "other"; },
		s => { s.live.head_sha = "other"; },
		s => { s.mac.conclusion = "failure"; },
		s => { s.mac.conclusion = "timed_out"; },
		s => { s.mac.labels = ["ubuntu-24.04"]; },
		s => { s.mac.labels.push("windows-latest"); },
		s => { delete s.mac.labels; },
		s => { s.mac.runner_id = 42; },
		s => { s.mac.runner_name = "mac"; },
		s => { s.mac.steps.push({ name: "Check out" }); },
		s => { delete s.mac.steps; },
		s => { s.mac.check_run_url += "4"; },
		s => { s.notes = []; },
		s => { s.notes[0].message = "Cancelled by a user"; },
		s => { s.notes[0].annotation_level = "notice"; },
		s => { s.run.pull_requests = []; },
		s => { s.run.pull_requests.push({number:11}); },
		s => { s.run.pull_requests[0].base.ref = "other"; },
		s => { s.run.pull_requests[0].head.sha = "previous"; },
		s => { s.pr.state = "closed"; },
		s => { s.pr.base.ref = "other"; },
		s => { s.pr.head.sha = "new"; },
		s => { s.pr.head.repo = null; },
		s => { s.live.run_attempt = 2; },
		s => { s.live.conclusion = "success"; },
		s => { s.live.status = "in_progress"; },
	]) {
		const s = fixture();
		change(s);
		await s.trigger();
		assert.deepEqual(s.writes, [], String(change));
	}
	for (const event of ["push","pull_request"]) {
		const race = fixture(event);
		race.advance = true;
		await race.trigger();
		assert.deepEqual(race.writes, []);
	}
	const other = fixture("push");
	other.run.head_branch = "other";
	await other.trigger();
	assert.deepEqual(other.writes, []);
	const push = fixture("push");
	push.main.commit.sha = "new";
	await push.trigger();
	assert.deepEqual(push.writes, []);
});

test("API errors are visible and cannot authorize a rerun", async () => {
	const s = fixture();
	s.error = new Error("run lookup failed");
	await assert.rejects(s.trigger(), /run lookup failed/);
	assert.deepEqual(s.writes, []);
});

test("both successful siblings must have run on exactly the expected platform", async () => {
	for (const index of [1,2]) {
		for (const fault of ["missing", "changed", "extra", "pending"]) {
			const s = fixture();
			const job = s.jobs[index];
			if (fault === "missing") delete job.labels;
			if (fault === "changed") job.labels = s.jobs[3-index].labels;
			if (fault === "extra") job.labels.push("other");
			if (fault === "pending") job.status = "in_progress";
			await s.trigger();
			assert.deepEqual(s.writes,[],job.name + " " + fault);
		}
	}
});
