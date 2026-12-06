#!/usr/bin/env python3
"""Offline unit checks for worker URL ownership and resumable artifact uploads."""
from pathlib import Path
from contextlib import closing
import sqlite3
from tempfile import TemporaryDirectory
from unittest import TestCase, main
from unittest.mock import patch
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "training-worker"))
import app as worker  # noqa: E402
from fastapi import HTTPException  # noqa: E402


class FakeResponse:
    def __init__(self, status_code=201, headers=None, text="", payload=None):
        self.status_code = status_code
        self.headers = headers or {}
        self.text = text
        self.payload = payload or {}

    def json(self):
        return self.payload

    def raise_for_status(self):
        if self.status_code >= 400:
            raise RuntimeError(f"HTTP {self.status_code}")


class WorkerSecurityTests(TestCase):
    def setUp(self):
        self.original_url = worker.SUPABASE_URL
        worker.SUPABASE_URL = "https://project-test.supabase.co"
        self.owner = "123e4567-e89b-12d3-a456-426614174000"

    def tearDown(self):
        worker.SUPABASE_URL = self.original_url

    def test_signed_dataset_url_requires_same_owner_folder(self):
        good = f"https://project-test.supabase.co/storage/v1/object/sign/aurora-training/{self.owner}/data.jsonl?token=fake"
        worker.validate_dataset_url(good, self.owner)
        other = "123e4567-e89b-12d3-a456-426614174001"
        bad = f"https://project-test.supabase.co/storage/v1/object/sign/aurora-training/{other}/data.jsonl?token=fake"
        with self.assertRaises(HTTPException) as raised:
            worker.validate_dataset_url(bad, self.owner)
        self.assertEqual(raised.exception.status_code, 403)


    def test_refresh_dataset_url_uses_only_owner_path_and_validates_result(self):
        original_key = worker.SUPABASE_SERVICE_ROLE_KEY
        worker.SUPABASE_SERVICE_ROLE_KEY = "unit-test-service-secret"
        expected = f"/storage/v1/object/sign/aurora-training/{self.owner}/dataset.jsonl?token=refreshed"
        captured = {}

        def fake_post(url, headers, json, **kwargs):
            captured["url"] = url
            captured["headers"] = headers
            captured["body"] = json
            return FakeResponse(200, payload={"signedURL": expected})

        try:
            with patch.object(worker.requests, "post", side_effect=fake_post):
                refreshed = worker.refresh_dataset_url(self.owner, f"{self.owner}/dataset.jsonl")
            self.assertEqual(refreshed, f"https://project-test.supabase.co{expected}")
            self.assertEqual(captured["body"], {"expiresIn": 300})
            self.assertEqual(captured["headers"]["Authorization"], "Bearer unit-test-service-secret")
        finally:
            worker.SUPABASE_SERVICE_ROLE_KEY = original_key

    def test_refresh_dataset_url_rejects_other_owner_before_network(self):
        other = "123e4567-e89b-12d3-a456-426614174001"
        with patch.object(worker.requests, "post") as post:
            with self.assertRaises(RuntimeError):
                worker.refresh_dataset_url(self.owner, f"{other}/secret.jsonl")
            post.assert_not_called()

    def test_job_status_never_exposes_signed_url_or_internal_path(self):
        original_db_path = worker.DB_PATH
        try:
            with TemporaryDirectory() as folder:
                worker.DB_PATH = Path(folder) / "jobs.sqlite3"
                worker.init_db()
                import json
                with closing(sqlite3.connect(worker.DB_PATH)) as db:
                    db.execute(
                        "INSERT INTO jobs(job_id,owner_id,status,progress,job_type,base_model,payload_json,work_dir) VALUES(?,?,?,?,?,?,?,?)",
                        ("123e4567-e89b-12d3-a456-426614174002", self.owner, "queued", 0, "sft", "Qwen/test", json.dumps({"dataset_url":"https://secret.invalid/?token=hidden"}), "/srv/private/path"),
                    )
                    db.commit()
                public = worker.get_job("123e4567-e89b-12d3-a456-426614174002")
                self.assertNotIn("payload_json", public)
                self.assertNotIn("work_dir", public)
                self.assertNotIn("dataset_url", str(public))
                self.assertNotIn("secret.invalid", str(public))
        finally:
            worker.DB_PATH = original_db_path

    def test_resumable_artifact_upload_uses_direct_storage_host_and_chunks(self):
        original_key = worker.SUPABASE_SERVICE_ROLE_KEY
        original_bucket = worker.ARTIFACT_BUCKET
        worker.SUPABASE_SERVICE_ROLE_KEY = "unit-test-service-secret"
        worker.ARTIFACT_BUCKET = "aurora-models"
        offsets = []
        captured = {}

        def fake_post(url, headers, **kwargs):
            captured["endpoint"] = url
            captured["metadata"] = headers.get("Upload-Metadata", "")
            captured["create_headers"] = headers
            return FakeResponse(201, {"Location": "/storage/v1/upload/resumable/test-upload"})

        def fake_patch(url, data, headers, **kwargs):
            size = len(data)
            old_offset = int(headers["Upload-Offset"])
            new_offset = old_offset + size
            offsets.append((old_offset, size))
            return FakeResponse(204, {"Upload-Offset": str(new_offset)})

        try:
            with TemporaryDirectory() as folder:
                artifact = Path(folder) / "weights.safetensors"
                artifact.write_bytes(b"x" * (6 * 1024 * 1024 + 123))
                with patch.object(worker.requests, "post", side_effect=fake_post), patch.object(worker.requests, "patch", side_effect=fake_patch):
                    worker.upload_file_resumable(artifact, f"{self.owner}/job/weights.safetensors")
            self.assertTrue(captured["endpoint"].startswith("https://project-test.storage.supabase.co/"))
            self.assertIn("Tus-Resumable", captured["create_headers"])
            self.assertEqual(len(offsets), 2)
            self.assertEqual(offsets[0][1], 6 * 1024 * 1024)
            self.assertEqual(offsets[1][1], 123)
        finally:
            worker.SUPABASE_SERVICE_ROLE_KEY = original_key
            worker.ARTIFACT_BUCKET = original_bucket


if __name__ == "__main__":
    main(verbosity=2)
