import { cleanString, enforceRateLimit, errorMessage, json, preflight, readJson, requireUser } from "../_shared/http.ts";

async function makeClient() {
  const url = Deno.env.get("SUPABASE_URL") || "";
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  if (!url || !key) throw new Error("Server-side Supabase service configuration is incomplete.");
  const { createClient } = await import("https://esm.sh/@supabase/supabase-js@2.49.1");
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
}
function slugify(value: string) {
  const base = value.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 64);
  return base.length >= 3 ? base : `org-${crypto.randomUUID().slice(0, 8)}`;
}
function token() {
  const bytes = new Uint8Array(32); crypto.getRandomValues(bytes);
  let binary = ""; for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}
async function sha256(value: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

Deno.serve(async (req: Request) => {
  const options = preflight(req); if (options) return options;
  try {
    const user = await requireUser(req);
    await enforceRateLimit(req, user.id, "organization-management", 30);
    const body = await readJson(req);
    const action = cleanString(body.action, 24);
    const db = await makeClient();

    if (action === "list") {
      const { data, error } = await db.from("organization_memberships")
        .select("organization_id,role,joined_at,organizations(id,name,slug,owner_id,created_at)")
        .eq("user_id", user.id).order("joined_at", { ascending: false });
      if (error) throw new Error(error.message);
      const rows = data || [];
      const orgIds = rows.map((r: any) => r.organization_id);
      const memberCounts = new Map<string, number>();
      if (orgIds.length) {
        const { data: counts, error: countError } = await db.from("organization_memberships").select("organization_id").in("organization_id", orgIds);
        if (countError) throw new Error(countError.message);
        for (const item of counts || []) memberCounts.set(item.organization_id, (memberCounts.get(item.organization_id) || 0) + 1);
      }
      const { data: personalBilling } = await db.from("billing_subscriptions").select("plan,status,current_period_end,organization_id,updated_at").eq("user_id", user.id).is("organization_id", null).order("updated_at", { ascending: false }).limit(1);
      const { data: orgBilling } = orgIds.length ? await db.from("billing_subscriptions").select("plan,status,current_period_end,organization_id,updated_at").in("organization_id", orgIds).order("updated_at", { ascending: false }).limit(20) : { data: [] };
      const billingRows = [...(personalBilling || []), ...(orgBilling || [])].sort((a: any, b: any) => new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime());
      return json({ organizations: rows.map((r: any) => ({ ...r.organizations, role: r.role, joined_at: r.joined_at, member_count: memberCounts.get(r.organization_id) || 1 })), billing: billingRows[0] || { plan: "free", status: "active" }, billing_accounts: billingRows });
    }

    if (action === "create") {
      if (user.is_anonymous || !user.email || !user.email_confirmed_at) return json({ error: "Create a permanent AURORA account and verify its email before creating an organisation. You can still use the personal workspace anonymously." }, 403);
      const name = cleanString(body.name, 120);
      if (name.length < 2) return json({ error: "Organisation name must contain at least two characters." }, 400);
      const { count, error: countError } = await db.from("organization_memberships").select("id", { count: "exact", head: true }).eq("user_id", user.id);
      if (countError) throw new Error(countError.message);
      if ((count || 0) >= 20) return json({ error: "This account has reached the 20-organisation limit." }, 429);
      const slug = `${slugify(name)}-${crypto.randomUUID().slice(0, 6)}`;
      const { data: org, error } = await db.from("organizations").insert({ name, slug, owner_id: user.id }).select("id,name,slug,owner_id,created_at").single();
      if (error) throw new Error(error.message);
      const { error: memberError } = await db.from("organization_memberships").insert({ organization_id: org.id, user_id: user.id, role: "owner" });
      if (memberError) { await db.from("organizations").delete().eq("id", org.id); throw new Error(memberError.message); }
      return json({ organization: { ...org, role: "owner", member_count: 1 } }, 201);
    }

    if (["members", "invite", "update-role", "remove-member"].includes(action)) {
      const organizationId = cleanString(body.organization_id, 64);
      if (!/^[0-9a-f-]{36}$/i.test(organizationId)) return json({ error: "A valid organisation ID is required." }, 400);
      const { data: membership, error: membershipError } = await db.from("organization_memberships").select("role").eq("organization_id", organizationId).eq("user_id", user.id).maybeSingle();
      if (membershipError) throw new Error(membershipError.message);
      if (!membership) return json({ error: "You are not a member of this organisation." }, 403);
      if (action === "members") {
        const { data, error } = await db.from("organization_memberships").select("user_id,role,joined_at,user_profiles(email,display_name)").eq("organization_id", organizationId).order("joined_at", { ascending: true });
        if (error) throw new Error(error.message);
        return json({ members: data || [], role: membership.role });
      }
      if (action === "update-role" || action === "remove-member") {
        if (!["owner", "admin"].includes(membership.role)) return json({ error: "Only organisation owners and administrators can manage member access." }, 403);
        if (user.is_anonymous || !user.email || !user.email_confirmed_at) return json({ error: "Verify your permanent account before changing organisation membership." }, 403);
        const targetUserId = cleanString(body.user_id, 64);
        if (!/^[0-9a-f-]{36}$/i.test(targetUserId)) return json({ error: "A valid target user ID is required." }, 400);
        const { data: target, error: targetError } = await db.from("organization_memberships").select("role").eq("organization_id", organizationId).eq("user_id", targetUserId).maybeSingle();
        if (targetError) throw new Error(targetError.message);
        if (!target) return json({ error: "The selected user is not a member of this organisation." }, 404);
        if (target.role === "owner") return json({ error: "The organisation owner cannot be changed or removed here. Implement an audited ownership-transfer process before transferring ownership." }, 403);
        if (membership.role === "admin" && target.role === "admin") return json({ error: "Administrators cannot change or remove another administrator; ask the organisation owner." }, 403);
        if (action === "update-role") {
          const nextRole = cleanString(body.role, 20);
          if (!["admin", "member", "viewer"].includes(nextRole)) return json({ error: "Role must be admin, member or viewer. Owner transfer is a separate controlled operation." }, 400);
          if (membership.role !== "owner" && nextRole === "admin") return json({ error: "Only the organisation owner can grant administrator privileges." }, 403);
          const { error } = await db.from("organization_memberships").update({ role: nextRole }).eq("organization_id", organizationId).eq("user_id", targetUserId);
          if (error) throw new Error(error.message);
          return json({ updated: true, user_id: targetUserId, role: nextRole });
        }
        const { error: keyRevokeError } = await db.from("developer_api_keys").update({ revoked_at: new Date().toISOString() }).eq("organization_id", organizationId).eq("user_id", targetUserId).is("revoked_at", null);
        if (keyRevokeError) throw new Error(`Could not revoke organisation-scoped API keys before removal: ${keyRevokeError.message}`);
        const { error } = await db.from("organization_memberships").delete().eq("organization_id", organizationId).eq("user_id", targetUserId);
        if (error) throw new Error(error.message);
        return json({ removed: true, user_id: targetUserId, organisation_api_keys_revoked: true });
      }
      if (!["owner", "admin"].includes(membership.role)) return json({ error: "Only organisation owners and administrators can invite members." }, 403);
      if (user.is_anonymous || !user.email || !user.email_confirmed_at) return json({ error: "Verify your permanent AURORA account email before inviting team members." }, 403);
      const email = cleanString(body.email, 254).toLowerCase();
      const role = cleanString(body.role, 20) || "member";
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ error: "Enter a valid email address." }, 400);
      if (!["admin", "member", "viewer"].includes(role)) return json({ error: "Invitation role must be admin, member or viewer." }, 400);
      if (membership.role !== "owner" && role === "admin") return json({ error: "Only the organisation owner can invite a new administrator." }, 403);
      const base = (Deno.env.get("AURORA_APP_BASE_URL") || "").replace(/\/$/, "");
      if (!base || !/^https:\/\//i.test(base)) return json({ error: "Set AURORA_APP_BASE_URL to the public HTTPS application URL before creating invitations." }, 503);
      const rawToken = token();
      const { error } = await db.from("organization_invitations").insert({ organization_id: organizationId, email, role, token_hash: await sha256(rawToken), invited_by: user.id, expires_at: new Date(Date.now() + 7 * 86400000).toISOString() });
      if (error) throw new Error(error.message);
      const inviteUrl = `${base}/?aurora_invite=${encodeURIComponent(rawToken)}`;
      const mailKey = Deno.env.get("RESEND_API_KEY") || "";
      const from = Deno.env.get("RESEND_FROM") || "";
      let emailSent = false;
      let emailNote = "Share the one-time invitation link securely. It expires in 7 days.";
      if (mailKey && from) {
        try {
          const response = await fetch("https://api.resend.com/emails", { method: "POST", headers: { Authorization: `Bearer ${mailKey}`, "Content-Type": "application/json" }, body: JSON.stringify({ from, to: [email], subject: "You have been invited to AURORA", html: `<p>You have been invited to join an AURORA organisation.</p><p><a href="${inviteUrl}">Accept invitation</a></p><p>This link expires in seven days and can be used once.</p>` }), signal: AbortSignal.timeout(15000) });
          emailSent = response.ok;
          if (!response.ok) emailNote = `Email delivery failed (HTTP ${response.status}); share the invitation link manually.`;
        } catch {
          emailNote = "Email delivery service was unreachable. Copy and share the one-time invitation link manually; it expires in 7 days.";
        }
      } else emailNote = "Email delivery is not configured. Copy and share this invitation link manually; it expires in 7 days.";
      return json({ invitation_created: true, invite_url: inviteUrl, email_sent: emailSent, note: emailNote }, 201);
    }

    if (action === "accept") {
      const inviteToken = cleanString(body.token, 200);
      if (inviteToken.length < 32) return json({ error: "Invitation token is invalid." }, 400);
      if (user.is_anonymous || !user.email || !user.email_confirmed_at) return json({ error: "Sign in to a permanent AURORA account with a verified email address before accepting an organisation invitation." }, 403);
      const { data: invitation, error } = await db.from("organization_invitations").select("id,organization_id,email,role,expires_at,accepted_at").eq("token_hash", await sha256(inviteToken)).maybeSingle();
      if (error) throw new Error(error.message);
      if (!invitation || invitation.accepted_at || new Date(invitation.expires_at).getTime() < Date.now()) return json({ error: "Invitation is invalid, expired or already used." }, 410);
      if (String(invitation.email).toLowerCase() !== user.email.toLowerCase()) return json({ error: "Sign in with the email address that received this invitation." }, 403);
      const { error: addError } = await db.from("organization_memberships").upsert({ organization_id: invitation.organization_id, user_id: user.id, role: invitation.role }, { onConflict: "organization_id,user_id" });
      if (addError) throw new Error(addError.message);
      const { error: acceptedError } = await db.from("organization_invitations").update({ accepted_at: new Date().toISOString() }).eq("id", invitation.id).is("accepted_at", null);
      if (acceptedError) throw new Error(acceptedError.message);
      return json({ accepted: true, organization_id: invitation.organization_id, role: invitation.role });
    }
    return json({ error: "Action must be list, create, members, invite, update-role, remove-member or accept." }, 400);
  } catch (error) { return json({ error: errorMessage(error) }, 500); }
});
