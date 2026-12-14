"""Validation behavior for shared skill frontmatter and activation cues."""
import importlib.util
from pathlib import Path
import tempfile
import unittest

spec = importlib.util.spec_from_file_location(
    "validate_skills", Path(__file__).with_name("validate-agent-skills.py")
)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class SkillMetadataTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.skill = self.root / ".agents/skills/example/SKILL.md"
        self.skill.parent.mkdir(parents=True)
        self.write("---\nname: example\ndescription: Use when an example task applies.\n---\n")

    def write(self, content):
        self.skill.write_text(content, encoding="utf-8")

    def test_valid_quoted_metadata_and_nested_optional_fields(self):
        self.write(
            '---\nname: "example"\ndescription: "Use for example tasks."\n'
            "metadata:\n  compatibility: test\n---\n"
        )
        self.assertEqual(module.validate(self.root), [".agents/skills/example/SKILL.md"])

    def test_missing_opening_or_closing_delimiter_is_rejected(self):
        self.write("name: example\ndescription: Use when relevant.\n---\n")
        with self.assertRaisesRegex(ValueError, "opening"):
            module.read_metadata(self.skill)
        self.write("---\nname: example\ndescription: Use when relevant.\n")
        with self.assertRaisesRegex(ValueError, "closing"):
            module.read_metadata(self.skill)

    def test_missing_or_empty_required_fields_are_rejected(self):
        for content, field in (
            ("---\ndescription: Use when relevant.\n---\n", "name"),
            ("---\nname: example\n---\n", "description"),
            ("---\nname: ''\ndescription: Use when relevant.\n---\n", "name"),
            ("---\nname: example\ndescription: ''\n---\n", "description"),
        ):
            self.write(content)
            with self.subTest(field=field), self.assertRaisesRegex(ValueError, field):
                module.read_metadata(self.skill)

    def test_duplicate_required_fields_are_rejected(self):
        for content, field in (
            (
                "---\nname: example\nname: example\n"
                "description: Use when relevant.\n---\n",
                "name",
            ),
            (
                "---\nname: example\ndescription: Use when relevant.\n"
                "description: Use for relevant tasks.\n---\n",
                "description",
            ),
        ):
            self.write(content)
            with self.subTest(field=field), self.assertRaisesRegex(ValueError, f"duplicate {field}"):
                module.read_metadata(self.skill)

    def test_name_must_match_skill_directory(self):
        self.write("---\nname: other\ndescription: Use when relevant.\n---\n")
        with self.assertRaisesRegex(ValueError, "does not match"):
            module.read_metadata(self.skill)

    def test_description_must_include_activation_cue(self):
        for cue in ("Use when", "Use for", "Use after"):
            self.write(f"---\nname: example\ndescription: {cue} an example task.\n---\n")
            module.read_metadata(self.skill)
        self.write("---\nname: example\ndescription: An example task.\n---\n")
        with self.assertRaisesRegex(ValueError, "activation cue"):
            module.read_metadata(self.skill)

    def test_malformed_top_level_metadata_is_rejected(self):
        self.write("---\nname example\ndescription: Use when relevant.\n---\n")
        with self.assertRaisesRegex(ValueError, "invalid top-level"):
            module.read_metadata(self.skill)


if __name__ == "__main__":
    unittest.main()
