#!/usr/bin/env python3
"""Structural and local source validation for the AURORA AI 8.0 source package."""
from pathlib import Path
from html.parser import HTMLParser
import shutil
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
MIGRATIONS = sorted(p.name for p in (ROOT / "supabase/migrations").glob("*.sql"))
EXPECTED_MIGRATIONS = 7
required = [
    "index.html", "app.js", "styles.css", "config.js", "README.md",
    "ARCHITECTURE.md", "AUDIT-AND-IMPLEMENTATION.md", "CHANGELOG-8.0.md",
    "supabase/config.toml", "supabase/.env.example",
    "supabase/functions/_shared/models.ts", "supabase/functions/_shared/http.ts",
    "supabase/functions/ai-chat/index.ts", "supabase/functions/ai-compare/index.ts",
    "supabase/functions/models/index.ts", "supabase/functions/research/index.ts",
    "supabase/functions/question-discovery/index.ts", "supabase/functions/autonomous-research/index.ts",
    "supabase/functions/code-run/index.ts", "supabase/functions/image-gen/index.ts",
    "supabase/functions/video-gen/index.ts", "supabase/functions/security-scan/index.ts",
    "supabase/functions/developer-keys/index.ts", "supabase/functions/aurora-api/index.ts",
    "supabase/functions/model-evaluate/index.ts", "supabase/functions/training-jobs/index.ts",
    "supabase/functions/training-status/index.ts", "supabase/functions/admin-stats/index.ts",
    "supabase/functions/organization-management/index.ts", "supabase/functions/billing/index.ts",
    "supabase/functions/stripe-webhook/index.ts",
    "training-worker/app.py", "training-worker/Dockerfile", "training-worker/requirements.txt",
    "training-worker/.env.example", "training-worker/README.md",
    "scripts/validate_typescript.cjs", "scripts/validate_typescript_types.cjs", "scripts/deno-globals.d.ts",
    "scripts/validate_package.py", "scripts/test_training_worker.py",
    ".github/workflows/validate-aurora.yml",
]
required += [f"supabase/migrations/{name}" for name in MIGRATIONS]
missing = [p for p in required if not (ROOT / p).is_file()]
if missing:
    print("FAIL missing files:", ", ".join(missing)); sys.exit(1)
if len(MIGRATIONS) != EXPECTED_MIGRATIONS:
    print(f"FAIL expected {EXPECTED_MIGRATIONS} migrations, found {len(MIGRATIONS)}: {MIGRATIONS}"); sys.exit(1)

class PageParser(HTMLParser):
    def __init__(self):
        super().__init__()
        self.pages = []
    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        classes = attrs.get("class", "").split()
        value = attrs.get("data-page")
        if "nav-item" in classes and value:
            self.pages.append(value)

html_raw = (ROOT / "index.html").read_text(encoding="utf-8")
parser = PageParser()
try:
    parser.feed(html_raw); parser.close()
except Exception as exc:
    print("FAIL HTML parser:", exc); sys.exit(1)
if len(parser.pages) != 19 or len(set(parser.pages)) != 19:
    print(f"FAIL expected 19 unique navigation pages, found {len(parser.pages)}: {parser.pages}"); sys.exit(1)

app = (ROOT / "app.js").read_text(encoding="utf-8")
missing_routes = [page for page in parser.pages if f"case'{page}':" not in app]
if missing_routes:
    print("FAIL navigation page(s) have no renderer route:", ", ".join(missing_routes)); sys.exit(1)
for expected_page in ("neurallab", "organization"):
    if expected_page not in parser.pages:
        print(f"FAIL required new page route missing: {expected_page}"); sys.exit(1)
html = html_raw.lower()
if any(token in html for token in ('id="logingate"', 'id="loginform"', 'id="registerform"', 'id="authgate"')):
    print("FAIL a visible blocking login gate was detected in index.html"); sys.exit(1)
if (ROOT / "render.yaml").exists():
    print("FAIL unexpected Render configuration is included"); sys.exit(1)
if (ROOT / "training-worker/server.py").exists() or (ROOT / "training-worker/train.py").exists():
    print("FAIL obsolete duplicate GPU worker entrypoints are included"); sys.exit(1)

config = (ROOT / "config.js").read_text(encoding="utf-8")
if "8.0.0-enterprise-resilience" not in config or "version:'8.0'" not in app:
    print("FAIL app version is not 8.0"); sys.exit(1)
for feature in (
    "flushCloudQueue", "exportEncryptedBackup", "importEncryptedBackup", "deleteCloudWorkspace",
    "runModelBenchmark", "renderDeveloperApi", "createDeveloperApiKey", "revokeDeveloperKey",
    "renderNeuralLab", "uploadTrainingDataset", "startTrainingJob", "cancelTrainingJob",
    "createOrUpgradeAccount", "sendPasswordReset", "renderOrganization", "startBillingCheckout",
    "openBillingPortal", "stream:true", "openPage:(page)=>setPage(page)",
):
    if feature not in app:
        print(f"FAIL required feature marker missing from app.js: {feature}"); sys.exit(1)
if "tus-js-client@4" not in html or "new window.tus.Upload" not in app:
    print("FAIL large-dataset resumable upload integration is incomplete"); sys.exit(1)
if "model-evaluate" not in app or "model_evaluations" not in (ROOT / "supabase/functions/admin-stats/index.ts").read_text(encoding="utf-8"):
    print("FAIL model evaluation integration is incomplete"); sys.exit(1)
if "AES-GCM" not in app or "PBKDF2" not in app:
    print("FAIL encrypted backup cryptography markers are missing"); sys.exit(1)

models = (ROOT / "supabase/functions/_shared/models.ts").read_text(encoding="utf-8")
for marker in ('"anthropic"', '"gemini"', '"mistral"', 'generateContent', 'streamGenerateContent', 'x-api-key', 'x-goog-api-key', 'AURORA_PROVIDER_IDS'):
    if marker not in models:
        print(f"FAIL provider gateway missing marker: {marker}"); sys.exit(1)
if 'target.provider !== "local"' not in models:
    print("FAIL server-side API key requirement for non-local provider aliases is missing"); sys.exit(1)

identity_migration = (ROOT / "supabase/migrations/20261206230000_aurora8_identity_organizations_billing.sql").read_text(encoding="utf-8").lower()
for marker in ("user_profiles", "organizations", "organization_memberships", "organization_invitations", "organization_resources", "billing_subscriptions", "billing_events", "enable row level security"):
    if marker not in identity_migration:
        print(f"FAIL identity/billing migration missing marker: {marker}"); sys.exit(1)
for name in MIGRATIONS:
    if not (ROOT / "supabase/migrations" / name).read_text(encoding="utf-8").strip():
        print(f"FAIL empty migration: {name}"); sys.exit(1)

billing = (ROOT / "supabase/functions/billing/index.ts").read_text(encoding="utf-8")
webhook = (ROOT / "supabase/functions/stripe-webhook/index.ts").read_text(encoding="utf-8")
api = (ROOT / "supabase/functions/aurora-api/index.ts").read_text(encoding="utf-8")
org = (ROOT / "supabase/functions/organization-management/index.ts").read_text(encoding="utf-8")
for marker in ("STRIPE_SECRET_KEY", "checkout/sessions", "billing_portal/sessions", "organization_id"):
    if marker not in billing:
        print(f"FAIL billing implementation missing marker: {marker}"); sys.exit(1)
for marker in ("Stripe-Signature", "verifyStripeSignature", "billing_events", "processing_status", "customer.subscription.updated"):
    if marker not in webhook:
        print(f"FAIL Stripe webhook security/lifecycle marker missing: {marker}"); sys.exit(1)
for marker in ("aur_live_", "text/event-stream", "stream", "aurora_consume_developer_api_limit"):
    if marker not in api:
        print(f"FAIL Developer API missing marker: {marker}"); sys.exit(1)
for marker in ("email_confirmed_at", "organization_invitations", "update-role", "remove-member", "sha256"):
    if marker.lower() not in org.lower():
        print(f"FAIL organisation identity/invitation marker missing: {marker}"); sys.exit(1)

worker = (ROOT / "training-worker/app.py").read_text(encoding="utf-8")
for marker in ("train_sft", "train_from_scratch", "LoraConfig", "GPT2LMHeadModel", "validate_dataset_url", "owner_folder", "MAX_PENDING_JOBS", "MAX_PENDING_JOBS_PER_OWNER", "upload_artifacts", "upload_file_resumable", "Tus-Resumable", "refresh_dataset_url", "resume_from_checkpoint", "TrainingCancelled", "journal_mode=WAL"):
    if marker not in worker:
        print(f"FAIL training worker missing marker: {marker}"); sys.exit(1)
for name in ("training-jobs", "training-status"):
    source = (ROOT / f"supabase/functions/{name}/index.ts").read_text(encoding="utf-8")
    if "requireUser" not in source or "enforceRateLimit" not in source:
        print(f"FAIL {name} endpoint missing authentication or rate limiting"); sys.exit(1)

if shutil.which("node"):
    for command in (["node", "--check", str(ROOT / "app.js")],
                    ["node", str(ROOT / "scripts/validate_typescript.cjs")],
                    ["node", str(ROOT / "scripts/validate_typescript_types.cjs")]):
        result = subprocess.run(command, cwd=ROOT, capture_output=True, text=True)
        if result.returncode:
            print(result.stdout); print(result.stderr); sys.exit(result.returncode)
        print(result.stdout.strip() or f"PASS {' '.join(command[:2])}")
else:
    print("SKIP JavaScript/TypeScript validation: Node.js is not installed")

if shutil.which("python"):
    result = subprocess.run([sys.executable, "-m", "py_compile", str(ROOT / "training-worker/app.py")], capture_output=True, text=True)
    if result.returncode:
        print(result.stderr); sys.exit(result.returncode)
    print("PASS GPU worker Python syntax")
    result = subprocess.run([sys.executable, str(ROOT / "scripts/test_training_worker.py")], cwd=ROOT, capture_output=True, text=True)
    if result.returncode:
        print(result.stdout); print(result.stderr); sys.exit(result.returncode)
    print(result.stdout.strip() or "PASS GPU worker mocked security/upload tests")
else:
    print("SKIP Python validation: Python is not installed")

function_count = len(list((ROOT / "supabase/functions").glob("*/index.ts")))
print("PASS HTML parse and 19 unique navigation routes with renderers")
print("PASS seven timestamped migrations present")
print("PASS provider adapters and API streaming source markers")
print("PASS identity, organisation, Stripe webhook and billing source markers")
print("PASS training persistence, checkpoint recovery, owner checks and TUS source markers")
print(f"PASS {function_count} Supabase Edge Function entrypoints found")
print("NOTE live migrations, provider requests, Stripe/email delivery and GPU training require owner deployment and real credentials")
