import importlib.util
from copy import deepcopy
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location("image_retention", Path(__file__).resolve().parents[1] / "scripts/cleanup-project-images.py")
retention = importlib.util.module_from_spec(spec)
spec.loader.exec_module(retention)


def image(number, tags=None, digests=None):
    return {"id": "sha256:" + f"{number:064x}", "created": f"2026-11-{number:02d}T10:00:00Z", "tags": tags if tags is not None else [f"reklamny-shturman-app:v{number}"], "digests": digests or [], "size": 1000}


class ImageRetentionTests(unittest.TestCase):
    def setUp(self):
        self.images = [image(number) for number in range(1, 7)]

    def ids(self, plan, key):
        return {row["id"] for row in plan[key]}

    def test_keeps_three_latest(self):
        plan = retention.make_plan(self.images, set(), 3)
        self.assertEqual(self.ids(plan, "retained"), {image(n)["id"] for n in [4, 5, 6]})
        self.assertEqual(self.ids(plan, "candidates"), {image(n)["id"] for n in [1, 2, 3]})

    def test_protects_any_container_reference(self):
        plan = retention.make_plan(self.images, {image(1)["id"]}, 3)
        self.assertIn(image(1)["id"], self.ids(plan, "retained"))
        self.assertNotIn(image(1)["id"], self.ids(plan, "candidates"))

    def test_protects_production_tag_even_without_container(self):
        self.images[0]["tags"].append("reklamny-shturman-app:0.1.0")
        self.assertIn(image(1)["id"], self.ids(retention.make_plan(self.images, set(), 3), "retained"))

    def test_protects_other_repository_tag(self):
        self.images[0]["tags"].append("plov-bot:stable")
        self.assertNotIn(image(1)["id"], self.ids(retention.make_plan(self.images, set(), 3), "candidates"))

    def test_protects_other_repository_digest(self):
        self.images[0]["digests"] = ["other-app@sha256:" + "a" * 64]
        self.assertNotIn(image(1)["id"], self.ids(retention.make_plan(self.images, set(), 3), "candidates"))

    def test_all_aliases_are_explicit(self):
        self.images[0]["tags"].append("reklamny-shturman-app:before-v2")
        candidate = next(row for row in retention.make_plan(self.images, set(), 3)["candidates"] if row["id"] == image(1)["id"])
        self.assertEqual(candidate["tags"], sorted(self.images[0]["tags"]))

    def test_no_candidates_if_too_few_images(self):
        self.assertEqual(retention.make_plan(self.images[:2], set(), 3)["candidates"], [])

    def test_empty_inventory_is_noop(self):
        self.assertEqual(retention.make_plan([], set(), 3)["candidates"], [])

    def test_all_referenced_images_are_kept(self):
        self.assertEqual(retention.make_plan(self.images, {row["id"] for row in self.images}, 3)["candidates"], [])

    def test_rejects_unrelated_inventory(self):
        with self.assertRaises(ValueError):
            retention.make_plan([image(1, tags=["plov-bot:stable"])], set(), 3)

    def test_rejects_duplicate_ids(self):
        with self.assertRaises(ValueError):
            retention.make_plan(self.images + [image(1)], set(), 3)

    def test_rejects_malformed_metadata(self):
        for change in [{"id": "short-id"}, {"created": "yesterday"}, {"created": "2026-11-01T00:00:00"}, {"tags": []}, {"tags": ["reklamny-shturman-app:bad tag"]}, {"size": -1}, {"size": True}, {"digests": ["invalid"]}]:
            with self.subTest(change=change), self.assertRaises(ValueError):
                retention.make_plan([{**image(1), **change}], set(), 3)

    def test_rejects_too_short_retention(self):
        for keep in [0, 1, 2, True, 51]:
            with self.subTest(keep=keep), self.assertRaises(ValueError):
                retention.make_plan(self.images, set(), keep)

    def test_order_does_not_change_plan(self):
        self.assertEqual(retention.make_plan(self.images, set(), 3), retention.make_plan(list(reversed(self.images)), set(), 3))

    def test_accepts_unchanged_plan(self):
        plan = retention.make_plan(self.images, set(), 3)
        retention.validate_plan(plan, self.images, set())

    def test_rejects_modified_plan(self):
        plan = retention.make_plan(self.images, set(), 3)
        for field, value in [("repository", "plov-bot"), ("format", 2), ("keep", 1), ("fingerprint", "0" * 64), ("candidates", [])]:
            changed = deepcopy(plan)
            changed[field] = value
            with self.subTest(field=field), self.assertRaises(ValueError):
                retention.validate_plan(changed, self.images, set())

    def test_new_image_invalidates_plan(self):
        plan = retention.make_plan(self.images, set(), 3)
        with self.assertRaises(ValueError):
            retention.validate_plan(plan, self.images + [image(7)], set())

    def test_new_reference_invalidates_plan(self):
        plan = retention.make_plan(self.images, set(), 3)
        with self.assertRaises(ValueError):
            retention.validate_plan(plan, self.images, {image(1)["id"]})

    def test_changed_tags_invalidate_plan(self):
        plan = retention.make_plan(self.images, set(), 3)
        changed = deepcopy(self.images)
        changed[0]["tags"].append("reklamny-shturman-app:new-reference")
        with self.assertRaises(ValueError):
            retention.validate_plan(plan, changed, set())

    def test_rechecks_candidate_before_each_removal(self):
        candidate = retention.make_plan(self.images, set(), 3)["candidates"][0]
        self.assertEqual(retention.candidate_tags(candidate, self.images, set(), 3), candidate["tags"])
        with self.assertRaises(ValueError):
            retention.candidate_tags(candidate, self.images, {candidate["id"]}, 3)

    def test_rejects_boolean_format(self):
        plan = retention.make_plan(self.images, set(), 3)
        plan["format"] = True
        with self.assertRaises(ValueError):
            retention.validate_plan(plan, self.images, set())

    def test_rejects_numeric_type_tampering(self):
        plan = retention.make_plan(self.images, set(), 3)
        plan["candidates"][0]["size"] = 1000.0
        with self.assertRaises(ValueError):
            retention.validate_plan(plan, self.images, set())

    def test_does_not_cross_new_retention_boundary(self):
        candidate = next(row for row in retention.make_plan(self.images, set(), 3)["candidates"] if row["id"] == image(3)["id"])
        with self.assertRaises(ValueError):
            retention.candidate_tags(candidate, self.images[:3], set(), 3)


if __name__ == "__main__":
    unittest.main()
