import {
	type APIRequestContext,
	expect,
	test,
} from "@playwright/test";
import {
	addProjectMember,
	authRequest,
	BASE_URL,
	cleanupProjectsByPrefix,
	cleanupUsersByPrefix,
	createProject,
	createUserWithPassword,
	newRunId,
	projectRoleIdByName,
	RESTRICTED_PASSWORD,
	signIn,
} from "../../tests/helpers/e2e-api";
import { createTask, openMcp, pluginUrl } from "../../tests/helpers/plugin";

const PLUGIN_ID = "com.paca.time-logging";
const PREFIX = "E2E_TIMELOG_";
const RUN_ID = newRunId();
const TODAY = new Date().toISOString().slice(0, 10);

const taskLogsUrl = (projectId: string, taskId: string) =>
	pluginUrl(PLUGIN_ID, `/projects/${projectId}/tasks/${taskId}/time-logs`);

async function seed(request: APIRequestContext, name: string) {
	await authRequest(request);
	const projectId = await createProject(request, `${PREFIX}${name}_${RUN_ID}`);
	const task = await createTask(request, projectId, `${PREFIX}${name}_task`);
	return { projectId, taskId: task.id };
}

async function logTime(
	request: APIRequestContext,
	projectId: string,
	taskId: string,
	minutes: number,
	note: string,
): Promise<string> {
	const response = await request.post(taskLogsUrl(projectId, taskId), {
		data: { spent_date: TODAY, minutes_spent: minutes, note },
	});
	expect(response.status(), await response.text()).toBe(201);
	return (await response.json()).data.id;
}

/** A signed-in API client for a new member of the project with `role`. */
async function member(
	request: APIRequestContext,
	playwright: Parameters<typeof createUserWithPassword>[1],
	projectId: string,
	role: "Editor" | "Viewer",
) {
	const username = `${PREFIX}${role}_${newRunId()}_${RUN_ID}`;
	const userId = await createUserWithPassword(request, playwright, {
		username,
		fullName: `Time ${role}`,
	});
	await addProjectMember(request, projectId, userId, [
		await projectRoleIdByName(request, projectId, role),
	]);
	const client = await playwright.request.newContext();
	const signedIn = await client.post(`${BASE_URL}/api/v1/auth/login`, {
		data: { username, password: RESTRICTED_PASSWORD, rememberMe: false },
	});
	expect(signedIn.ok(), await signedIn.text()).toBeTruthy();
	return client;
}

test.describe("Time logging plugin", () => {
	test.afterAll(async ({ request }) => {
		await cleanupProjectsByPrefix(request, PREFIX);
		await cleanupUsersByPrefix(request, PREFIX);
	});

	test("logs time on a task and totals it", async ({ page, request }) => {
		const { projectId, taskId } = await seed(request, "ui");
		await signIn(page);
		await page.goto(`${BASE_URL}/projects/${projectId}/tasks/${taskId}`);
		await expect(page.getByText("No time logged yet")).toBeVisible();

		const duration = page.getByPlaceholder("1h30m");
		const submit = page.getByRole("button", { name: "Log time" });
		await duration.fill("soon");
		await submit.click();
		await expect(page.getByText(/Enter a duration like/)).toBeVisible();

		await duration.fill("1h30m");
		await page.getByPlaceholder("Note (optional)").fill("Pairing");
		await submit.click();
		await expect(page.getByText("Pairing")).toBeVisible();
		await expect(page.getByText("1h 30m").first()).toBeVisible();

		await page.reload();
		await page.getByRole("button", { name: "Delete time log" }).click();
		await expect(page.getByText("No time logged yet")).toBeVisible();
	});

	test("the project's time tracking page lists the entries", async ({
		page,
		request,
	}) => {
		const { projectId, taskId } = await seed(request, "page");
		await logTime(request, projectId, taskId, 45, "Reviewing");

		await signIn(page);
		await page.goto(
			`${BASE_URL}/projects/${projectId}/plugins/${PLUGIN_ID}/time-tracking`,
		);
		await expect(
			page.getByRole("heading", { name: "Time Tracking" }),
		).toBeVisible();
		const row = page.getByRole("row", { name: /Reviewing/ });
		await expect(row).toContainText(`${PREFIX}page_task`);
		await expect(row).toContainText("45m");

		await row.getByRole("button", { name: "Edit time log" }).click();
		await page.getByPlaceholder("1h30m").fill("2h");
		await page.getByRole("button", { name: "Save" }).click();
		await expect(page.getByRole("row", { name: /Reviewing/ })).toContainText(
			"2h",
		);
	});

	test("members edit only their own entries; viewers cannot log", async ({
		request,
		playwright,
	}) => {
		const { projectId, taskId } = await seed(request, "rules");
		const adminLog = await logTime(request, projectId, taskId, 30, "Admin's");
		const editor = await member(request, playwright, projectId, "Editor");
		const viewer = await member(request, playwright, projectId, "Viewer");
		try {
			const own = await logTime(editor, projectId, taskId, 15, "Mine");
			const url = (id: string) => `${taskLogsUrl(projectId, taskId)}/${id}`;

			const foreign = await editor.patch(url(adminLog), {
				data: { minutes_spent: 1 },
			});
			expect(foreign.status()).toBe(403);
			expect((await editor.delete(url(adminLog))).status()).toBe(403);
			const edited = await editor.patch(url(own), {
				data: { minutes_spent: 20 },
			});
			expect(edited.status(), await edited.text()).toBe(200);

			// Seeing everyone's time needs time_logging:view_all.
			const all = await editor.get(
				pluginUrl(PLUGIN_ID, `/projects/${projectId}/time-logs`),
			);
			expect(all.status()).toBe(403);

			expect((await viewer.get(taskLogsUrl(projectId, taskId))).status()).toBe(
				200,
			);
			const denied = await viewer.post(taskLogsUrl(projectId, taskId), {
				data: { spent_date: TODAY, minutes_spent: 5 },
			});
			expect(denied.status()).toBe(403);
		} finally {
			await editor.dispose();
			await viewer.dispose();
		}
	});

	test("rejects entries with no date or no time", async ({ request }) => {
		const { projectId, taskId } = await seed(request, "invalid");
		for (const data of [
			{ minutes_spent: 10 },
			{ spent_date: TODAY, minutes_spent: 0 },
			{ spent_date: TODAY, minutes_spent: -5 },
		]) {
			const response = await request.post(taskLogsUrl(projectId, taskId), {
				data,
			});
			expect(response.status(), JSON.stringify(data)).toBe(400);
		}
	});

	test("the MCP tools log and list time", async ({ request }) => {
		const { projectId, taskId } = await seed(request, "mcp");
		const mcp = await openMcp(request, `${PREFIX}key_${RUN_ID}`);
		try {
			expect(await mcp.toolNames()).toContain("time_logging_log_time");
			const logged = await mcp.callTool("time_logging_log_time", {
				projectId,
				taskId,
				spentDate: TODAY,
				minutesSpent: 25,
				note: "From an agent",
			});
			expect(logged.isError, JSON.stringify(logged)).toBeFalsy();
			const listed = await mcp.callTool("time_logging_list_time_logs", {
				projectId,
				taskId,
			});
			expect(JSON.stringify(listed)).toContain("From an agent");
		} finally {
			await mcp.close();
		}
	});
});
