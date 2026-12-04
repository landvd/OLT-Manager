// 飞书资料修改申请的桌面管理接口（ADR-089）：指定审批人、查看与审批申请记录。只读写本地 SQLite。
export async function handleEditRequestRoutes(req, res, url, {
  getEditApprover,
  saveEditApprover,
  getFeishuKnownUsers,
  getEditRequests,
  decideEditRequest,
  notifyRequester = null,
  readBody,
  json
} = {}) {
  const { pathname } = url;
  if (!pathname.startsWith("/api/feishu/edit-")) return false;
  try {
    const decideMatch = req.method === "POST" ? pathname.match(/^\/api\/feishu\/edit-requests\/(\d+)\/decide$/) : null;
    if (req.method === "GET" && pathname === "/api/feishu/edit-approver") {
      const [approver, users] = await Promise.all([getEditApprover(), getFeishuKnownUsers({ limit: 100 })]);
      await json(res, 200, { ok: true, approver, users });
    } else if (req.method === "PUT" && pathname === "/api/feishu/edit-approver") {
      const body = await readBody(req);
      const openId = String(body?.openId || "").trim();
      if (openId) {
        const known = (await getFeishuKnownUsers({ limit: 500 })).find((user) => user.openId === openId);
        if (!known) return json(res, 400, { ok: false, error: "只能从和机器人说过话的飞书用户中选择审批人。" }).then(() => true);
        await json(res, 200, { ok: true, approver: await saveEditApprover({ openId, name: known.name || String(body?.name || "") }) });
      } else {
        await json(res, 200, { ok: true, approver: await saveEditApprover({ openId: "" }) });
      }
    } else if (req.method === "GET" && pathname === "/api/feishu/edit-requests") {
      const status = url.searchParams.get("status") || "";
      await json(res, 200, { ok: true, requests: await getEditRequests({ status, limit: Number(url.searchParams.get("limit")) || 100 }) });
    } else if (decideMatch && typeof decideEditRequest === "function") {
      const body = await readBody(req);
      if (typeof body?.approve !== "boolean") {
        await json(res, 400, { ok: false, error: "请明确选择同意或驳回。" });
        return true;
      }
      const outcome = await decideEditRequest({
        id: Number(decideMatch[1]),
        approve: body.approve,
        value: typeof body.value === "string" ? body.value : undefined,
        fromDesktop: true
      });
      if (outcome.status === "not-found") {
        await json(res, 404, { ok: false, error: outcome.message || "申请不存在。", outcome });
      } else if (outcome.status === "invalid" || outcome.status === "conflict" || outcome.status === "already") {
        await json(res, 409, { ok: false, error: outcome.message || "审批未生效。", outcome });
      } else {
        if (typeof notifyRequester === "function" && outcome.request?.requesterChatId && (outcome.status === "approved" || outcome.status === "rejected")) {
          try {
            await notifyRequester(outcome.request);
          } catch {
            // 通知外勤失败不影响桌面审批结果。
          }
        }
        await json(res, 200, { ok: true, outcome });
      }
    } else {
      return false;
    }
  } catch (error) {
    await json(res, error?.status || 400, { ok: false, error: error?.message || "资料修改申请接口失败" });
  }
  return true;
}
