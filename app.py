"""AURORA AI 8.0 GPU training worker.

Single-node, authenticated job service for supervised fine-tuning (LoRA) and
small from-scratch causal-language-model experiments. It is intentionally not
an arbitrary-code execution service: users select server-allow-listed models
and provide data files only.
"""
from __future__ import annotations

import base64
import csv
import hashlib
import hmac
import json
import os
import re
import shutil
import sqlite3
import tempfile
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
from typing import Any, Optional
from urllib.parse import quote, urljoin, urlparse

import requests
from fastapi import Depends, FastAPI, Header, HTTPException
from pydantic import BaseModel, Field, field_validator

APP_DIR = Path(__file__).resolve().parent
DATA_DIR = Path(os.getenv("WORKER_DATA_DIR", str(APP_DIR / "data")))
ARTIFACT_DIR = Path(os.getenv("WORKER_ARTIFACT_DIR", str(DATA_DIR / "artifacts")))
DB_PATH = Path(os.getenv("WORKER_DB_PATH", str(DATA_DIR / "jobs.sqlite3")))
DATA_DIR.mkdir(parents=True, exist_ok=True)
ARTIFACT_DIR.mkdir(parents=True, exist_ok=True)
JOB_DIR = DATA_DIR / "jobs"
JOB_DIR.mkdir(parents=True, exist_ok=True)

WORKER_API_KEY = os.getenv("AURORA_TRAINER_API_KEY", "")
SUPABASE_URL = os.getenv("SUPABASE_URL", "").rstrip("/")
SUPABASE_SERVICE_ROLE_KEY = os.getenv("SUPABASE_SERVICE_ROLE_KEY", "")
ARTIFACT_BUCKET = os.getenv("AURORA_MODEL_ARTIFACT_BUCKET", "aurora-models")
MAX_DATASET_BYTES = int(os.getenv("AURORA_MAX_DATASET_BYTES", str(50_000_000)))
MAX_TRAINING_STEPS = int(os.getenv("AURORA_MAX_TRAINING_STEPS", "1000"))
MAX_PENDING_JOBS = int(os.getenv("AURORA_MAX_PENDING_JOBS", "3"))
MAX_PENDING_JOBS_PER_OWNER = int(os.getenv("AURORA_MAX_PENDING_JOBS_PER_OWNER", "1"))
ALLOW_MODELS = {
    item.strip()
    for item in os.getenv(
        "AURORA_TRAINING_BASE_MODELS",
        "Qwen/Qwen2.5-0.5B-Instruct,TinyLlama/TinyLlama-1.1B-Chat-v1.0,aurora-small-transformer-from-scratch",
    ).split(",")
    if item.strip()
}

app = FastAPI(title="AURORA AI 8.0 Training Worker", version="8.0.0")
executor = ThreadPoolExecutor(max_workers=max(1, min(int(os.getenv("AURORA_TRAINING_WORKERS", "1")), 2)))
submit_lock = threading.Lock()


class CreateJob(BaseModel):
    job_id: str
    owner_id: str
    job_type: str
    base_model: str
    epochs: int = Field(default=1, ge=1, le=3)
    max_steps: int = Field(default=100, ge=10, le=1000)
    dataset_url: str
    dataset_path: str = ""
    dataset_name: str = "dataset.jsonl"
    consent_attested: bool

    @field_validator("job_id", "owner_id")
    @classmethod
    def validate_uuid(cls, value: str) -> str:
        try:
            return str(uuid.UUID(value))
        except ValueError as exc:
            raise ValueError("job_id and owner_id must be UUID values") from exc

    @field_validator("job_type")
    @classmethod
    def validate_type(cls, value: str) -> str:
        if value not in {"sft", "pretrain_small"}:
            raise ValueError("job_type must be sft or pretrain_small")
        return value


class CancelJob(BaseModel):
    reason: str = "Cancelled by administrator"


def init_db() -> None:
    with closing(sqlite3.connect(DB_PATH, timeout=30)) as db:
        db.execute("PRAGMA journal_mode=WAL")
        db.execute("PRAGMA synchronous=FULL")
        db.execute("PRAGMA busy_timeout=30000")
        db.execute(
            """CREATE TABLE IF NOT EXISTS jobs (
                job_id TEXT PRIMARY KEY,
                owner_id TEXT NOT NULL,
                status TEXT NOT NULL,
                progress INTEGER NOT NULL DEFAULT 0,
                job_type TEXT NOT NULL,
                base_model TEXT NOT NULL,
                result_json TEXT,
                error TEXT,
                payload_json TEXT,
                work_dir TEXT,
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
            )"""
        )
        columns = {row[1] for row in db.execute("PRAGMA table_info(jobs)").fetchall()}
        if "payload_json" not in columns:
            db.execute("ALTER TABLE jobs ADD COLUMN payload_json TEXT")
        if "work_dir" not in columns:
            db.execute("ALTER TABLE jobs ADD COLUMN work_dir TEXT")
        db.commit()


def update_job(job_id: str, **values: Any) -> None:
    allowed = {"status", "progress", "result_json", "error"}
    fields = {key: value for key, value in values.items() if key in allowed}
    if not fields:
        return
    assignments = ", ".join(f"{key} = ?" for key in fields)
    params = list(fields.values()) + [time.strftime("%Y-%m-%d %H:%M:%S", time.gmtime()), job_id]
    with closing(sqlite3.connect(DB_PATH, timeout=30)) as db:
        db.execute(
            f"UPDATE jobs SET {assignments}, updated_at = ? WHERE job_id = ?",
            params,
        )
        db.commit()


class TrainingCancelled(Exception):
    pass


def is_job_cancelled(job_id: str) -> bool:
    with closing(sqlite3.connect(DB_PATH, timeout=30)) as db:
        row = db.execute("SELECT status FROM jobs WHERE job_id=?", (job_id,)).fetchone()
    return bool(row and row[0] == "cancelled")


def get_job(job_id: str) -> Optional[dict[str, Any]]:
    # Never expose stored signed dataset URLs or internal filesystem paths in the public status response.
    with closing(sqlite3.connect(DB_PATH, timeout=30)) as db:
        db.row_factory = sqlite3.Row
        row = db.execute(
            "SELECT job_id,owner_id,status,progress,job_type,base_model,result_json,error,created_at,updated_at FROM jobs WHERE job_id = ?",
            (job_id,),
        ).fetchone()
        if not row:
            return None
        result = dict(row)
        result["result"] = json.loads(result.pop("result_json") or "null")
        return result



def require_worker_key(authorization: str | None = Header(default=None)) -> None:
    if not WORKER_API_KEY:
        raise HTTPException(status_code=503, detail="Training worker authentication is not configured")
    supplied = authorization or ""
    token = supplied[7:].strip() if supplied.lower().startswith("bearer ") else ""
    if not token or not hmac.compare_digest(token, WORKER_API_KEY):
        raise HTTPException(status_code=401, detail="Invalid worker credential")


def validate_dataset_url(value: str, owner_id: str) -> None:
    if not SUPABASE_URL:
        raise HTTPException(status_code=503, detail="SUPABASE_URL must be configured on the worker")
    parsed = urlparse(value)
    expected = urlparse(SUPABASE_URL)
    expected_prefix = f"/storage/v1/object/sign/{'aurora-training'}/"
    if parsed.scheme != "https" or parsed.netloc != expected.netloc or not parsed.path.startswith(expected_prefix):
        raise HTTPException(status_code=400, detail="Dataset URL must be a signed object URL from the configured aurora-training bucket")
    object_path = parsed.path[len(expected_prefix):]
    owner_folder = object_path.split("/", 1)[0]
    if owner_folder != owner_id:
        raise HTTPException(status_code=403, detail="Dataset object must belong to the authenticated job owner")


def refresh_dataset_url(owner_id: str, dataset_path: str) -> str:
    """Create a fresh short-lived signed URL for a previously verified private object path."""
    if not SUPABASE_URL or not SUPABASE_SERVICE_ROLE_KEY:
        raise RuntimeError("Cannot refresh a dataset URL without worker Supabase service configuration")
    if not dataset_path.startswith(f"{owner_id}/") or ".." in Path(dataset_path).parts:
        raise RuntimeError("Stored dataset path is outside the authenticated owner's folder")
    endpoint = f"{SUPABASE_URL}/storage/v1/object/sign/aurora-training/{quote(dataset_path, safe='/')}"
    response = requests.post(endpoint, headers={
        "apikey": SUPABASE_SERVICE_ROLE_KEY,
        "Authorization": f"Bearer {SUPABASE_SERVICE_ROLE_KEY}",
        "Content-Type": "application/json",
    }, json={"expiresIn": 300}, timeout=(15, 30), allow_redirects=False)
    response.raise_for_status()
    data = response.json()
    signed = data.get("signedURL") or data.get("signedUrl")
    if not signed:
        raise RuntimeError("Supabase did not return a refreshed signed dataset URL")
    if signed.startswith("http://") or signed.startswith("https://"):
        refreshed = signed
    else:
        if signed.startswith("/storage/v1/"):
            refreshed = f"{SUPABASE_URL}{signed}"
        elif signed.startswith("/object/"):
            refreshed = f"{SUPABASE_URL}/storage/v1{signed}"
        else:
            refreshed = f"{SUPABASE_URL}/storage/v1/{signed.lstrip('/')}"
    validate_dataset_url(refreshed, owner_id)
    return refreshed


def create_job(payload: CreateJob) -> dict[str, Any]:
    if payload.base_model not in ALLOW_MODELS:
        raise HTTPException(status_code=403, detail="Base model is not on the worker allow-list")
    if payload.job_type == "pretrain_small" and payload.base_model != "aurora-small-transformer-from-scratch":
        raise HTTPException(status_code=400, detail="Choose aurora-small-transformer-from-scratch for from-scratch training")
    if payload.job_type == "sft" and payload.base_model == "aurora-small-transformer-from-scratch":
        raise HTTPException(status_code=400, detail="SFT requires a pretrained base model")
    if payload.consent_attested is not True:
        raise HTTPException(status_code=400, detail="Dataset rights and consent attestation is required")
    if payload.max_steps > MAX_TRAINING_STEPS:
        raise HTTPException(status_code=400, detail=f"max_steps exceeds worker policy limit ({MAX_TRAINING_STEPS})")
    validate_dataset_url(payload.dataset_url, payload.owner_id)
    if payload.dataset_path and (not payload.dataset_path.startswith(f"{payload.owner_id}/") or ".." in Path(payload.dataset_path).parts):
        raise HTTPException(status_code=403, detail="Dataset storage path must be inside the authenticated owner's private folder")

    existing = get_job(payload.job_id)
    if existing:
        if existing["owner_id"] != payload.owner_id:
            raise HTTPException(status_code=409, detail="Job identifier is already in use")
        return existing

    with closing(sqlite3.connect(DB_PATH, timeout=30)) as db:
        pending, pending_owner = db.execute(
            "SELECT COUNT(*), COALESCE(SUM(CASE WHEN owner_id=? THEN 1 ELSE 0 END),0) FROM jobs WHERE status IN ('queued','running')",
            (payload.owner_id,),
        ).fetchone()
        if pending_owner >= MAX_PENDING_JOBS_PER_OWNER:
            raise HTTPException(status_code=429, detail=f"Your account already has {MAX_PENDING_JOBS_PER_OWNER} active or queued training job(s). Wait for one to finish or cancel it.")
        if pending >= MAX_PENDING_JOBS:
            raise HTTPException(status_code=429, detail=f"Training queue is full ({MAX_PENDING_JOBS} active or queued jobs). Retry later.")
        db.execute(
            "INSERT INTO jobs(job_id,owner_id,status,progress,job_type,base_model,payload_json,work_dir) VALUES(?,?,?,?,?,?,?,?)",
            (payload.job_id, payload.owner_id, "queued", 0, payload.job_type, payload.base_model, json.dumps(payload.model_dump()), str(JOB_DIR / payload.job_id)),
        )
        db.commit()
    executor.submit(run_training_job, payload.model_dump())
    return get_job(payload.job_id) or {}


def download_dataset(url: str, destination: Path) -> tuple[int, str]:
    response = requests.get(url, stream=True, timeout=(15, 120), allow_redirects=False)
    response.raise_for_status()
    declared = int(response.headers.get("content-length", "0") or 0)
    if declared > MAX_DATASET_BYTES:
        raise ValueError(f"Dataset exceeds worker limit of {MAX_DATASET_BYTES} bytes")
    digest = hashlib.sha256()
    total = 0
    with destination.open("wb") as handle:
        for chunk in response.iter_content(chunk_size=1024 * 1024):
            if not chunk:
                continue
            total += len(chunk)
            if total > MAX_DATASET_BYTES:
                raise ValueError(f"Dataset exceeds worker limit of {MAX_DATASET_BYTES} bytes")
            digest.update(chunk)
            handle.write(chunk)
    if total == 0:
        raise ValueError("Dataset file is empty")
    return total, digest.hexdigest()


def read_examples(path: Path) -> list[dict[str, Any]]:
    suffix = path.suffix.lower()
    rows: list[dict[str, Any]] = []
    if suffix in {".jsonl", ".ndjson"}:
        with path.open("r", encoding="utf-8-sig") as handle:
            for line_number, line in enumerate(handle, 1):
                if not line.strip():
                    continue
                try:
                    value = json.loads(line)
                except json.JSONDecodeError as exc:
                    raise ValueError(f"Invalid JSONL at line {line_number}: {exc.msg}") from exc
                if isinstance(value, dict):
                    rows.append(value)
    elif suffix == ".json":
        value = json.loads(path.read_text(encoding="utf-8-sig"))
        if isinstance(value, list):
            rows = [item for item in value if isinstance(item, dict)]
        elif isinstance(value, dict):
            rows = [value]
    elif suffix == ".csv":
        with path.open("r", encoding="utf-8-sig", newline="") as handle:
            rows = [dict(row) for row in csv.DictReader(handle)]
    else:
        rows = [{"text": line.strip()} for line in path.read_text(encoding="utf-8-sig").splitlines() if line.strip()]
    if not rows:
        raise ValueError("Dataset contains no usable records")
    if len(rows) > 100_000:
        raise ValueError("Dataset contains more than 100,000 records; split it into smaller reviewed datasets")
    return rows


def example_to_text(row: dict[str, Any], require_pairs: bool = False) -> str:
    messages = row.get("messages")
    if isinstance(messages, list):
        parts = []
        for message in messages:
            if not isinstance(message, dict):
                continue
            role = str(message.get("role", "user"))[:20]
            content = message.get("content", "")
            if isinstance(content, list):
                content = " ".join(str(part.get("text", "")) for part in content if isinstance(part, dict))
            if isinstance(content, str) and content.strip():
                parts.append(f"{role}: {content.strip()}")
        if parts:
            return "\n".join(parts)
    prompt = row.get("prompt") or row.get("instruction") or row.get("question")
    completion = row.get("completion") or row.get("response") or row.get("answer")
    if isinstance(prompt, str) and isinstance(completion, str) and prompt.strip() and completion.strip():
        return f"user: {prompt.strip()}\nassistant: {completion.strip()}"
    if not require_pairs:
        text = row.get("text") or row.get("content")
        if isinstance(text, str) and text.strip():
            return text.strip()
        return "\n".join(str(v) for v in row.values() if isinstance(v, str) and v.strip())
    return ""


def find_lora_targets(model: Any) -> list[str]:
    import torch

    names = []
    for name, module in model.named_modules():
        if isinstance(module, torch.nn.Linear) and not name.endswith("lm_head"):
            leaf = name.split(".")[-1]
            if leaf not in names:
                names.append(leaf)
    if not names:
        raise RuntimeError("No supported linear layers found for LoRA on this architecture")
    return names



def train_sft(rows: list[dict[str, Any]], base_model: str, work_dir: Path, payload: dict[str, Any], job_id: str) -> dict[str, Any]:
    import torch
    from datasets import Dataset
    from peft import LoraConfig, TaskType, get_peft_model
    from transformers import AutoModelForCausalLM, AutoTokenizer, DataCollatorForLanguageModeling, Trainer, TrainingArguments, TrainerCallback

    texts = [example_to_text(row, require_pairs=True) for row in rows]
    texts = [text for text in texts if text and len(text) <= 100_000]
    if len(texts) < 5:
        raise ValueError("SFT dataset needs at least 5 valid JSONL records with messages[] or prompt/completion fields so a held-out evaluation set can be created")

    token = os.getenv("HF_TOKEN") or None
    dtype = torch.float16 if torch.cuda.is_available() else torch.float32
    tokenizer = AutoTokenizer.from_pretrained(base_model, token=token, trust_remote_code=False, use_fast=True)
    if tokenizer.pad_token is None:
        tokenizer.pad_token = tokenizer.eos_token or tokenizer.unk_token
    tokenizer.padding_side = "right"
    model = AutoModelForCausalLM.from_pretrained(base_model, token=token, trust_remote_code=False, torch_dtype=dtype)
    model.config.use_cache = False

    if os.getenv("AURORA_USE_LORA", "true").lower() == "true":
        lora = LoraConfig(
            task_type=TaskType.CAUSAL_LM,
            r=int(os.getenv("AURORA_LORA_R", "8")),
            lora_alpha=int(os.getenv("AURORA_LORA_ALPHA", "16")),
            lora_dropout=float(os.getenv("AURORA_LORA_DROPOUT", "0.05")),
            target_modules=find_lora_targets(model),
        )
        model = get_peft_model(model, lora)

    dataset = Dataset.from_dict({"text": texts}).train_test_split(test_size=0.2, seed=42)
    max_length = int(os.getenv("AURORA_MAX_SEQUENCE_LENGTH", "1024"))
    def tokenize_batch(batch):
        return tokenizer(batch["text"], truncation=True, max_length=max_length)
    tokenized = dataset.map(tokenize_batch, batched=True, remove_columns=["text"])
    args = TrainingArguments(
        output_dir=str(work_dir / "trainer"),
        num_train_epochs=float(payload.get("epochs", 1)),
        max_steps=int(payload.get("max_steps", 100)),
        per_device_train_batch_size=1,
        gradient_accumulation_steps=4,
        learning_rate=float(os.getenv("AURORA_SFT_LEARNING_RATE", "0.00002")),
        logging_steps=5,
        eval_strategy="no",
        save_strategy="steps",
        save_steps=max(1, min(int(os.getenv("AURORA_CHECKPOINT_STEPS", "25")), int(payload.get("max_steps", 100)))),
        save_total_limit=max(1, min(int(os.getenv("AURORA_CHECKPOINT_RETENTION", "3")), 10)),
        report_to=[],
        fp16=torch.cuda.is_available(),
        bf16=False,
        gradient_checkpointing=torch.cuda.is_available(),
        remove_unused_columns=False,
        optim="adamw_torch",
    )
    class AuroraProgressCallback(TrainerCallback):
        def on_step_end(self, args, state, control, **kwargs):
            if is_job_cancelled(job_id):
                control.should_training_stop = True
                return control
            progress = min(92, max(1, int((state.global_step / max(1, int(payload.get("max_steps", 100)))) * 90)))
            update_job(job_id, status="running", progress=progress)
            return control
        def on_train_begin(self, args, state, control, **kwargs):
            update_job(job_id, status="running", progress=1)
            return control
    trainer = Trainer(
        model=model,
        args=args,
        train_dataset=tokenized["train"],
        eval_dataset=tokenized["test"],
        data_collator=DataCollatorForLanguageModeling(tokenizer=tokenizer, mlm=False),
        processing_class=tokenizer,
        callbacks=[AuroraProgressCallback()],
    )
    has_checkpoint = any((work_dir / "trainer").glob("checkpoint-*"))
    train_result = trainer.train(resume_from_checkpoint=True if has_checkpoint else None)
    if is_job_cancelled(job_id):
        raise TrainingCancelled("Training cancelled by the account owner.")
    eval_metrics = trainer.evaluate()
    model_dir = work_dir / "model"
    model_dir.mkdir(parents=True, exist_ok=True)
    trainer.save_model(str(model_dir))
    tokenizer.save_pretrained(str(model_dir))
    metrics = {key: float(value) for key, value in {**train_result.metrics, **eval_metrics}.items() if isinstance(value, (int, float))}
    if "eval_loss" in metrics:
        import math
        metrics["eval_perplexity"] = float(math.exp(min(metrics["eval_loss"], 20)))
    metrics["evaluation_examples"] = len(tokenized["test"])
    return {"model_dir": model_dir, "metrics": metrics, "examples": len(texts), "model_type": "fine_tuned"}


def train_from_scratch(rows: list[dict[str, Any]], work_dir: Path, payload: dict[str, Any], job_id: str) -> dict[str, Any]:
    import torch
    from datasets import Dataset
    from tokenizers import Tokenizer, decoders, models, pre_tokenizers, trainers
    from transformers import GPT2Config, GPT2LMHeadModel, PreTrainedTokenizerFast, DataCollatorForLanguageModeling, Trainer, TrainingArguments, TrainerCallback

    texts = [example_to_text(row, require_pairs=False) for row in rows]
    texts = [text for text in texts if text]
    corpus_chars = sum(len(text) for text in texts)
    if len(texts) < 5 or corpus_chars < 500:
        raise ValueError("From-scratch pretraining requires at least 5 records and 500 characters of reviewed corpus text")

    tokenizer_model = Tokenizer(models.BPE(unk_token="<unk>"))
    tokenizer_model.pre_tokenizer = pre_tokenizers.ByteLevel(add_prefix_space=False)
    tokenizer_model.decoder = decoders.ByteLevel()
    special = ["<unk>", "<s>", "</s>", "<pad>"]
    tokenizer_trainer = trainers.BpeTrainer(vocab_size=min(8000, max(512, int(os.getenv("AURORA_SCRATCH_VOCAB_SIZE", "4000")))), min_frequency=2, special_tokens=special)
    corpus_file = work_dir / "corpus.txt"
    corpus_file.write_text("\n".join(texts), encoding="utf-8")
    tokenizer_model.train([str(corpus_file)], tokenizer_trainer)
    tokenizer = PreTrainedTokenizerFast(
        tokenizer_object=tokenizer_model,
        unk_token="<unk>", bos_token="<s>", eos_token="</s>", pad_token="<pad>",
    )
    vocab_size = len(tokenizer)
    config = GPT2Config(
        vocab_size=vocab_size,
        n_positions=512,
        n_ctx=512,
        n_embd=256,
        n_layer=4,
        n_head=4,
        bos_token_id=tokenizer.bos_token_id,
        eos_token_id=tokenizer.eos_token_id,
    )
    model = GPT2LMHeadModel(config)
    dataset = Dataset.from_dict({"text": texts}).train_test_split(test_size=0.2, seed=42)
    def tokenize_batch(batch):
        return tokenizer(batch["text"], truncation=True, max_length=512)
    tokenized = dataset.map(tokenize_batch, batched=True, remove_columns=["text"])
    args = TrainingArguments(
        output_dir=str(work_dir / "trainer"),
        num_train_epochs=float(payload.get("epochs", 1)),
        max_steps=int(payload.get("max_steps", 100)),
        per_device_train_batch_size=1,
        gradient_accumulation_steps=4,
        learning_rate=float(os.getenv("AURORA_SCRATCH_LEARNING_RATE", "0.0003")),
        logging_steps=5,
        eval_strategy="no",
        save_strategy="steps",
        save_steps=max(1, min(int(os.getenv("AURORA_CHECKPOINT_STEPS", "25")), int(payload.get("max_steps", 100)))),
        save_total_limit=max(1, min(int(os.getenv("AURORA_CHECKPOINT_RETENTION", "3")), 10)),
        report_to=[],
        fp16=torch.cuda.is_available(),
        bf16=False,
        gradient_checkpointing=False,
        remove_unused_columns=False,
        optim="adamw_torch",
    )
    class AuroraProgressCallback(TrainerCallback):
        def on_step_end(self, args, state, control, **kwargs):
            if is_job_cancelled(job_id):
                control.should_training_stop = True
                return control
            progress = min(92, max(1, int((state.global_step / max(1, int(payload.get("max_steps", 100)))) * 90)))
            update_job(job_id, status="running", progress=progress)
            return control
        def on_train_begin(self, args, state, control, **kwargs):
            update_job(job_id, status="running", progress=1)
            return control
    trainer = Trainer(
        model=model,
        args=args,
        train_dataset=tokenized["train"],
        eval_dataset=tokenized["test"],
        data_collator=DataCollatorForLanguageModeling(tokenizer=tokenizer, mlm=False),
        processing_class=tokenizer,
        callbacks=[AuroraProgressCallback()],
    )
    has_checkpoint = any((work_dir / "trainer").glob("checkpoint-*"))
    train_result = trainer.train(resume_from_checkpoint=True if has_checkpoint else None)
    if is_job_cancelled(job_id):
        raise TrainingCancelled("Training cancelled by the account owner.")
    eval_metrics = trainer.evaluate()
    model_dir = work_dir / "model"
    model_dir.mkdir(parents=True, exist_ok=True)
    trainer.save_model(str(model_dir))
    tokenizer.save_pretrained(str(model_dir))
    metrics = {key: float(value) for key, value in {**train_result.metrics, **eval_metrics}.items() if isinstance(value, (int, float))}
    if "eval_loss" in metrics:
        import math
        metrics["eval_perplexity"] = float(math.exp(min(metrics["eval_loss"], 20)))
    metrics["evaluation_examples"] = len(tokenized["test"])
    return {"model_dir": model_dir, "metrics": metrics, "examples": len(texts), "model_type": "from_scratch", "parameter_count": sum(p.numel() for p in model.parameters())}


def _b64(value: str) -> str:
    return base64.b64encode(value.encode("utf-8")).decode("ascii")


def upload_file_resumable(path: Path, object_name: str) -> None:
    """Upload a model file through Supabase Storage TUS in 6 MiB chunks."""
    project = urlparse(SUPABASE_URL)
    if project.hostname and project.hostname.endswith(".supabase.co"):
        project_id = project.hostname.split(".", 1)[0]
        storage_origin = f"{project.scheme}://{project_id}.storage.supabase.co"
    else:
        storage_origin = SUPABASE_URL
    endpoint = f"{storage_origin}/storage/v1/upload/resumable"
    size = path.stat().st_size
    if size <= 0:
        raise RuntimeError(f"Refusing to upload empty model artifact: {object_name}")
    if size > 2 * 1024 * 1024 * 1024:
        raise RuntimeError(f"Model artifact file exceeds the configured 2 GiB bucket limit: {object_name}")
    metadata = {
        "bucketName": ARTIFACT_BUCKET,
        "objectName": object_name,
        "contentType": "application/octet-stream",
        "cacheControl": "3600",
    }
    headers = {
        "apikey": SUPABASE_SERVICE_ROLE_KEY,
        "Authorization": f"Bearer {SUPABASE_SERVICE_ROLE_KEY}",
        "Tus-Resumable": "1.0.0",
        "Upload-Length": str(size),
        "Upload-Metadata": ",".join(f"{key} {_b64(value)}" for key, value in metadata.items()),
        "x-upsert": "true",
    }
    created = requests.post(endpoint, headers=headers, timeout=(30, 120), allow_redirects=False)
    if created.status_code not in (201, 204):
        raise RuntimeError(f"Supabase resumable upload creation failed for {object_name}: HTTP {created.status_code} {created.text[:250]}")
    location = created.headers.get("Location")
    if not location:
        raise RuntimeError(f"Supabase did not return a resumable upload URL for {object_name}")
    upload_url = urljoin(endpoint, location)
    upload_target = urlparse(upload_url)
    endpoint_target = urlparse(endpoint)
    if upload_target.scheme != "https" or upload_target.netloc != endpoint_target.netloc:
        raise RuntimeError("Supabase returned an unexpected upload host; refusing to send the service-role credential")

    offset = 0
    chunk_size = 6 * 1024 * 1024
    with path.open("rb") as handle:
        while offset < size:
            handle.seek(offset)
            chunk = handle.read(chunk_size)
            if not chunk:
                raise RuntimeError(f"Unexpected end of artifact file: {object_name}")
            last_error = None
            for attempt in range(4):
                try:
                    patched = requests.patch(
                        upload_url,
                        data=chunk,
                        headers={
                            "apikey": SUPABASE_SERVICE_ROLE_KEY,
                            "Authorization": f"Bearer {SUPABASE_SERVICE_ROLE_KEY}",
                            "Tus-Resumable": "1.0.0",
                            "Upload-Offset": str(offset),
                            "Content-Type": "application/offset+octet-stream",
                        },
                        timeout=(30, 600),
                        allow_redirects=False,
                    )
                    if patched.status_code == 204:
                        new_offset = int(patched.headers.get("Upload-Offset", offset + len(chunk)))
                        if new_offset <= offset or new_offset > size:
                            raise RuntimeError("Supabase returned an invalid resumable-upload offset")
                        offset = new_offset
                        last_error = None
                        break
                    if patched.status_code == 409:
                        head = requests.head(upload_url, headers={
                            "apikey": SUPABASE_SERVICE_ROLE_KEY,
                            "Authorization": f"Bearer {SUPABASE_SERVICE_ROLE_KEY}",
                            "Tus-Resumable": "1.0.0",
                            "Cache-Control": "no-store",
                        }, timeout=(30, 60), allow_redirects=False)
                        head.raise_for_status()
                        offset = int(head.headers.get("Upload-Offset", "0"))
                        last_error = None
                        break
                    raise RuntimeError(f"Supabase resumable chunk upload failed: HTTP {patched.status_code} {patched.text[:250]}")
                except requests.RequestException as exc:
                    last_error = exc
                    try:
                        head = requests.head(upload_url, headers={
                            "apikey": SUPABASE_SERVICE_ROLE_KEY,
                            "Authorization": f"Bearer {SUPABASE_SERVICE_ROLE_KEY}",
                            "Tus-Resumable": "1.0.0",
                            "Cache-Control": "no-store",
                        }, timeout=(30, 60), allow_redirects=False)
                        head.raise_for_status()
                        offset = int(head.headers.get("Upload-Offset", "0"))
                        last_error = None
                        break
                    except requests.RequestException as head_error:
                        last_error = head_error
                        if attempt < 3:
                            time.sleep(2 ** attempt)
            if last_error:
                raise RuntimeError(f"Supabase resumable upload could not recover for {object_name}: {last_error}")


def upload_artifacts(model_dir: Path, owner_id: str, job_id: str) -> dict[str, Any]:
    if not SUPABASE_URL or not SUPABASE_SERVICE_ROLE_KEY:
        raise RuntimeError("Worker artifact storage is not configured: set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY")
    files = [path for path in model_dir.rglob("*") if path.is_file()]
    if not files:
        raise RuntimeError("Training produced no model artifact files")
    prefix = f"{owner_id}/{job_id}"
    uploaded = 0
    total_bytes = 0
    for path in files:
        relative = path.relative_to(model_dir).as_posix()
        object_name = f"{prefix}/{relative}"
        upload_file_resumable(path, object_name)
        uploaded += 1
        total_bytes += path.stat().st_size
    return {
        "artifact_uri": f"supabase://{ARTIFACT_BUCKET}/{prefix}",
        "artifact_bucket": ARTIFACT_BUCKET,
        "artifact_prefix": prefix,
        "file_count": uploaded,
        "size_bytes": total_bytes,
        "upload_protocol": "tus-resumable",
    }


def run_training_job(payload: dict[str, Any]) -> None:
    job_id = payload["job_id"]
    work_dir = JOB_DIR / job_id
    work_dir.mkdir(parents=True, exist_ok=True)
    try:
        if is_job_cancelled(job_id):
            raise TrainingCancelled("Training cancelled before worker execution started.")
        update_job(job_id, status="running", progress=1, error=None)
        original_name = payload.get("dataset_name") or "dataset.jsonl"
        suffix = Path(str(original_name)).suffix.lower()
        if suffix not in {".jsonl", ".ndjson", ".json", ".csv", ".txt"}:
            suffix = ".jsonl"
        dataset_path = work_dir / f"dataset{suffix}"
        if dataset_path.exists() and dataset_path.stat().st_size > 0:
            size = dataset_path.stat().st_size
            digest = hashlib.sha256()
            with dataset_path.open("rb") as handle:
                for chunk in iter(lambda: handle.read(1024 * 1024), b""):
                    digest.update(chunk)
            dataset_hash = digest.hexdigest()
        else:
            download_path = work_dir / "dataset.download"
            source_url = payload["dataset_url"]
            if payload.get("dataset_path"):
                source_url = refresh_dataset_url(payload["owner_id"], payload["dataset_path"])
            size, dataset_hash = download_dataset(source_url, download_path)
            download_path.replace(dataset_path)
        if is_job_cancelled(job_id):
            raise TrainingCancelled("Training cancelled by the account owner.")
        update_job(job_id, status="running", progress=3)
        rows = read_examples(dataset_path)
        if payload["job_type"] == "sft":
            result = train_sft(rows, payload["base_model"], work_dir, payload, job_id)
        else:
            result = train_from_scratch(rows, work_dir, payload, job_id)
        if is_job_cancelled(job_id):
            raise TrainingCancelled("Training cancelled by the account owner.")
        update_job(job_id, status="running", progress=95)
        storage = upload_artifacts(result["model_dir"], payload["owner_id"], job_id)
        summary = {
            **storage,
            "model_type": result["model_type"],
            "base_model": payload["base_model"],
            "dataset_records": result["examples"],
            "dataset_bytes": size,
            "dataset_sha256": dataset_hash,
            "training_metrics": result["metrics"],
            "parameter_count": result.get("parameter_count"),
            "resumed_from_checkpoint": any((work_dir / "trainer").glob("checkpoint-*")),
            "notes": "Weights/adapters were trained by the configured GPU worker. Validation metrics are diagnostic; independent evaluation and human approval are required before production use.",
        }
        update_job(job_id, status="completed", progress=100, result_json=json.dumps(summary))
    except TrainingCancelled as exc:
        update_job(job_id, status="cancelled", progress=0, error=str(exc)[:1500])
    except Exception as exc:  # noqa: BLE001
        safe_error = re.sub(r"(?i)(bearer\s+)[^\s]+", r"\1[redacted]", str(exc))[:1500]
        update_job(job_id, status="failed", progress=0, error=safe_error)


@app.get("/healthz")
def healthz():
    return {"status": "ok", "service": "aurora-training-worker", "version": "8.0.0", "gpu_available": _gpu_available()}


def _gpu_available() -> bool:
    try:
        import torch
        return bool(torch.cuda.is_available())
    except Exception:
        return False


@app.post("/v1/jobs", dependencies=[Depends(require_worker_key)], status_code=202)
def submit_job(payload: CreateJob):
    if not WORKER_API_KEY:
        raise HTTPException(status_code=503, detail="Worker API key is not configured")
    if not SUPABASE_SERVICE_ROLE_KEY:
        raise HTTPException(status_code=503, detail="Supabase artifact storage credentials are not configured")
    with submit_lock:
        job = create_job(payload)
    return {"job_id": job.get("job_id"), "status": job.get("status"), "progress": job.get("progress", 0)}


@app.get("/v1/jobs/{job_id}", dependencies=[Depends(require_worker_key)])
def job_status(job_id: str):
    try:
        normalized = str(uuid.UUID(job_id))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail="Invalid job ID") from exc
    job = get_job(normalized)
    if not job:
        raise HTTPException(status_code=404, detail="Training job not found")
    return job


@app.post("/v1/jobs/{job_id}/cancel", dependencies=[Depends(require_worker_key)])
def cancel_job(job_id: str):
    try:
        normalized = str(uuid.UUID(job_id))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail="Invalid job ID") from exc
    job = get_job(normalized)
    if not job:
        raise HTTPException(status_code=404, detail="Training job not found")
    if job["status"] in {"completed", "failed", "cancelled"}:
        return {"job_id": normalized, "status": job["status"], "note": "Job is already terminal."}
    update_job(normalized, status="cancelled", error="Cancelled by owner request")
    return {"job_id": normalized, "status": "cancelled", "note": "Cancellation request recorded. Current training step may finish before the worker stops."}


@app.on_event("startup")
def startup():
    init_db()
    recoverable: list[dict[str, Any]] = []
    with closing(sqlite3.connect(DB_PATH, timeout=30)) as db:
        db.row_factory = sqlite3.Row
        rows = db.execute("SELECT job_id,payload_json,status FROM jobs WHERE status IN ('queued','running')").fetchall()
        for row in rows:
            payload_json = row["payload_json"]
            if not payload_json:
                db.execute("UPDATE jobs SET status='failed',progress=0,error=?,updated_at=CURRENT_TIMESTAMP WHERE job_id=?",
                           ("Legacy job has no persisted recovery payload. Submit it again; no checkpoint-resume metadata was stored.", row["job_id"]))
                continue
            try:
                recoverable.append(json.loads(payload_json))
                db.execute("UPDATE jobs SET status='queued',error=NULL,updated_at=CURRENT_TIMESTAMP WHERE job_id=?", (row["job_id"],))
            except (TypeError, json.JSONDecodeError):
                db.execute("UPDATE jobs SET status='failed',progress=0,error=?,updated_at=CURRENT_TIMESTAMP WHERE job_id=?",
                           ("Stored recovery payload is invalid. Submit the training job again.", row["job_id"]))
        db.commit()
    for payload in recoverable:
        executor.submit(run_training_job, payload)


@app.on_event("shutdown")
def shutdown():
    executor.shutdown(wait=False, cancel_futures=True)
