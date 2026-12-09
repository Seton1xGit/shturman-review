"""Plan and prune only unused historical images belonging to this project."""
import argparse
from datetime import datetime
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess

REPOSITORY = "reklamny-shturman-app"
ROOT = Path("/opt/reklamny-shturman")
IMAGE_ID = re.compile(r"sha256:[a-f0-9]{64}\Z")
TAG = re.compile(r"[A-Za-z0-9][A-Za-z0-9_./:-]*\Z")
DIGEST = re.compile(r"[A-Za-z0-9][A-Za-z0-9_./:-]*@sha256:[a-f0-9]{64}\Z")


def normalize(images, referenced):
    if not isinstance(images, list):
        raise ValueError("Expected image list")
    references = set(referenced)
    if any(not isinstance(value, str) or not IMAGE_ID.fullmatch(value) for value in references):
        raise ValueError("Invalid container image reference")
    result, ids, tags = [], set(), set()
    for row in images:
        if not isinstance(row, dict) or set(row) != {"id", "created", "tags", "digests", "size"}:
            raise ValueError("Incomplete image metadata")
        if not isinstance(row["id"], str) or not IMAGE_ID.fullmatch(row["id"]) or row["id"] in ids:
            raise ValueError("Invalid or duplicate image ID")
        if not isinstance(row["created"], str) or not row["created"].endswith("Z"):
            raise ValueError("Missing UTC creation time")
        datetime.fromisoformat(row["created"].replace("Z", "+00:00"))
        if type(row["size"]) is not int or row["size"] < 0:
            raise ValueError("Invalid image size")
        for field, pattern in [("tags", TAG), ("digests", DIGEST)]:
            values = row[field]
            if not isinstance(values, list) or any(not isinstance(value, str) or not pattern.fullmatch(value) for value in values) or len(set(values)) != len(values):
                raise ValueError("Invalid image references")
        if not row["tags"] or not any(tag.startswith(REPOSITORY + ":") for tag in row["tags"]):
            raise ValueError("Image does not belong to this repository")
        if tags.intersection(row["tags"]):
            raise ValueError("Duplicate tag across images")
        ids.add(row["id"])
        tags.update(row["tags"])
        result.append({**row, "tags": sorted(row["tags"]), "digests": sorted(row["digests"])})
    return sorted(result, key=lambda row: row["id"]), references


def make_plan(images, referenced, keep=3):
    if type(keep) is not int or not 3 <= keep <= 50:
        raise ValueError("Retain between 3 and 50 recent images")
    rows, references = normalize(images, referenced)
    recent = {row["id"] for row in sorted(rows, key=lambda row: (datetime.fromisoformat(row["created"].replace("Z", "+00:00")), row["id"]), reverse=True)[:keep]}
    retained, candidates = [], []
    for row in rows:
        reasons = []
        if row["id"] in recent:
            reasons.append("recent")
        if row["id"] in references:
            reasons.append("container_reference")
        if REPOSITORY + ":0.1.0" in row["tags"]:
            reasons.append("production_tag")
        if any(not tag.startswith(REPOSITORY + ":") for tag in row["tags"]) or any(not digest.startswith(REPOSITORY + "@") for digest in row["digests"]):
            reasons.append("other_repository_reference")
        if reasons:
            retained.append({**row, "reasons": reasons})
        else:
            candidates.append(row)
    fingerprint = hashlib.sha256(json.dumps({"images": rows, "references": sorted(references)}, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    return {"format": 1, "repository": REPOSITORY, "keep": keep, "fingerprint": fingerprint, "retained": retained, "candidates": candidates}


def validate_plan(plan, images, referenced):
    if not isinstance(plan, dict) or plan.get("format") != 1 or plan.get("repository") != REPOSITORY:
        raise ValueError("Unsupported cleanup plan")
    if json.dumps(plan, sort_keys=True, separators=(",", ":")) != json.dumps(make_plan(images, referenced, plan.get("keep")), sort_keys=True, separators=(",", ":")):
        raise ValueError("Plan or Docker inventory changed; review a new plan")


def candidate_tags(candidate, images, referenced, keep):
    current = make_plan(images, referenced, keep)
    if candidate not in current["candidates"]:
        raise ValueError("Candidate changed or became protected")
    return list(candidate["tags"])


def docker(*arguments):
    return subprocess.run(["docker", *arguments], check=True, capture_output=True, text=True, timeout=45).stdout


def read_inventory():
    ids = sorted(set(docker("image", "ls", "--no-trunc", "--format", "{{.ID}}", REPOSITORY).split()))
    if any(not IMAGE_ID.fullmatch(value) for value in ids):
        raise ValueError("Invalid Docker image IDs")
    template = '{"id":{{json .Id}},"created":{{json .Created}},"tags":{{json .RepoTags}},"digests":{{json .RepoDigests}},"size":{{json .Size}}}'
    images = [json.loads(line) for line in docker("image", "inspect", "--format", template, *ids).splitlines()] if ids else []
    containers = docker("ps", "--all", "--quiet", "--no-trunc").split()
    if any(not re.fullmatch(r"[a-f0-9]{64}", value) for value in containers):
        raise ValueError("Invalid Docker container IDs")
    referenced = set(docker("container", "inspect", "--format", "{{.Image}}", *containers).split()) if containers else set()
    return images, referenced


def plan_path(value):
    path = Path(value)
    if not path.is_absolute() or path.is_symlink() or not path.resolve().is_relative_to(ROOT.resolve()) or path.resolve() == ROOT.resolve():
        raise ValueError("Plan must be a regular file inside the project directory")
    return path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--write-plan", metavar="ABSOLUTE_PATH")
    mode.add_argument("--apply-plan", metavar="ABSOLUTE_PATH")
    parser.add_argument("--keep", type=int, default=None)
    args = parser.parse_args()
    completed = []
    try:
        images, referenced = read_inventory()
        if args.apply_plan:
            if args.keep is not None:
                raise ValueError("Retention is specified by the saved plan")
            path = plan_path(args.apply_plan)
            if not path.is_file() or stat.S_IMODE(path.stat().st_mode) != 0o600:
                raise ValueError("Saved plan must have mode 600")
            plan = json.loads(path.read_text())
            validate_plan(plan, images, referenced)
            for candidate in plan["candidates"]:
                live_images, live_referenced = read_inventory()
                tags = candidate_tags(candidate, live_images, live_referenced, plan["keep"])
                docker("image", "rm", "--no-prune", *tags)
                completed.append({"id": candidate["id"], "tags": tags})
            print(json.dumps({"status": "applied", "completed": completed}))
        else:
            plan = make_plan(images, referenced, 3 if args.keep is None else args.keep)
            if args.write_plan:
                path = plan_path(args.write_plan)
                fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
                with os.fdopen(fd, "w") as target:
                    json.dump(plan, target, indent=2)
                print(json.dumps({"status": "planned", "planFile": str(path), "candidateCount": len(plan["candidates"]), "retained": plan["retained"]}))
            else:
                print(json.dumps(plan, indent=2))
        return 0
    except (ValueError, OSError, subprocess.SubprocessError) as error:
        print(json.dumps({"status": "stopped", "errorType": type(error).__name__, "completed": completed}))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
