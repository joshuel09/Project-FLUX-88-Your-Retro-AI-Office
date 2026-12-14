#!/usr/bin/env python3
"""Validate metadata used to discover canonical Codex and Claude skills."""
from pathlib import Path
import re
import sys


ACTIVATION_CUE = re.compile(r"\buse\s+(?:when|for|after)\b", re.IGNORECASE)
FIELD = re.compile(r"^([A-Za-z][A-Za-z0-9_-]*):(?:\s*(.*))?$")


def scalar(value: str, field: str, path: Path) -> str:
    value = value.strip()
    if len(value) >= 2 and value[0] in "\"'" and value[-1] == value[0]:
        value = value[1:-1]
    elif value.startswith(("\"", "'")) or value.endswith(("\"", "'")):
        raise ValueError(f"{path}: malformed quoted {field}")
    return value.strip()


def read_metadata(path: Path) -> dict[str, str]:
    lines = path.read_text(encoding="utf-8").splitlines()
    if not lines or lines[0].strip() != "---":
        raise ValueError(f"{path}: missing opening YAML frontmatter delimiter")
    try:
        end = next(index for index, line in enumerate(lines[1:], 1) if line.strip() == "---")
    except StopIteration as error:
        raise ValueError(f"{path}: missing closing YAML frontmatter delimiter") from error

    metadata: dict[str, str] = {}
    for line_number, line in enumerate(lines[1:end], 2):
        if not line.strip() or line.lstrip().startswith("#") or line[0].isspace():
            continue
        match = FIELD.fullmatch(line)
        if not match:
            raise ValueError(f"{path}:{line_number}: invalid top-level frontmatter field")
        name, value = match.groups()
        if name in metadata:
            raise ValueError(f"{path}:{line_number}: duplicate {name} field")
        metadata[name] = scalar(value or "", name, path)

    for field in ("name", "description"):
        if not metadata.get(field):
            raise ValueError(f"{path}: missing or empty {field} field")
    if metadata["name"] != path.parent.name:
        raise ValueError(
            f"{path}: name {metadata['name']!r} does not match skill directory {path.parent.name!r}"
        )
    if not ACTIVATION_CUE.search(metadata["description"]):
        raise ValueError(
            f"{path}: description needs an activation cue such as 'Use when', 'Use for', or 'Use after'"
        )
    return metadata


def validate(root: Path) -> list[str]:
    skills = root / ".agents" / "skills"
    if not skills.is_dir():
        raise ValueError(f"Missing canonical skills directory: {skills}")
    files = sorted(skills.glob("*/SKILL.md"))
    if not files:
        raise ValueError(f"No canonical SKILL.md files found in {skills}")
    validated = []
    for path in files:
        read_metadata(path)
        validated.append(str(path.relative_to(root)))
    return validated


def main() -> int:
    root = Path(__file__).resolve().parents[1]
    try:
        skills = validate(root)
    except (OSError, ValueError) as error:
        print(error, file=sys.stderr)
        return 1
    print(f"Validated metadata and activation cues for {len(skills)} skill(s).")
    return 0


if __name__ == "__main__":
    sys.exit(main())
