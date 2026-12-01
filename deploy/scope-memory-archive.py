"""Prepare one AgentMesh source-bank export for document-scoped task import."""
import hashlib
import json
import re
import sys
import zipfile
from pathlib import Path


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def digest(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def tagged(tags, tag):
    require(isinstance(tags, list) and all(isinstance(value, str) for value in tags), "invalid tags")
    return [value for value in tags if not value.startswith("agentmesh-source:")] + [tag]


def prepare(read_path, write_path, source_id):
    require(re.fullmatch(r"[a-f0-9-]{36}", source_id), "invalid knowledge id")
    tag = "agentmesh-source:" + source_id
    with zipfile.ZipFile(read_path) as stream:
        files = stream.infolist()
        names = [file.filename for file in files]
        require(len(set(names)) == len(names), "duplicate archive entries")
        require(sum(file.file_size for file in files) <= 32 * 1024 * 1024, "archive too large")
        require(all(name in ("manifest.json", "observations.json") or
                    re.fullmatch(r"documents/\d{6}\.json", name) for name in names),
                "archive contains unsupported additional data")
        manifest = json.loads(stream.read("manifest.json"))
        require(manifest.get("source_bank_id") == "hub-v1-source-" + source_id, "wrong source bank")
        require(manifest.get("archive_type", "documents") == "documents", "unexpected archive type")
        require(not any(manifest.get(key) for key in (
            "mental_model_count", "knowledge_page_count", "attachment_count",
            "directive_count", "webhook_count", "invalidated_memory_count", "includes_history",
        )), "archive includes unsupported bank data")
        document_names = [name for name in names if name.startswith("documents/")]
        require(len(document_names) == manifest.get("document_count") and len(document_names) <= 1,
                "source bank does not contain exactly its own document or an empty archive")
        observations = json.loads(stream.read("observations.json")) if "observations.json" in names else []
        require(isinstance(observations, list) and len(observations) == manifest.get("observation_count"),
                "invalid observation count")
        doc = json.loads(stream.read(document_names[0])) if document_names else None
        facts = (doc.get("facts") or []) if doc else []
        require(isinstance(facts, list) and len(facts) == manifest.get("fact_count"), "invalid fact count")
        require(doc is not None or not observations, "observations without source document")
        body = None
        if doc:
            require(doc.get("id") == source_id, "wrong document id")
            body = doc.get("original_text")
            require(isinstance(body, str), "missing original document")
            doc["tags"] = tagged(doc.get("tags", []), tag)
            params = doc.get("retain_params")
            if params is not None:
                require(isinstance(params, dict), "invalid retain parameters")
                params["observation_scopes"] = [[tag]]
        units = []
        for fact in facts:
            kind = fact.get("fact_type")
            require(kind in ("world", "experience") and isinstance(fact.get("text"), str), "unexpected fact format")
            fact["tags"] = tagged(fact.get("tags", []), tag)
            fact["observation_scopes"] = [[tag]]
            units.append(digest(kind + "\0" + fact["text"]))
        for observation in observations:
            refs = observation.get("sources")
            require(isinstance(refs, list) and refs and all(
                ref.get("document_id") == source_id and
                isinstance(ref.get("fact_index"), int) and 0 <= ref["fact_index"] < len(facts)
                for ref in refs
            ), "observation refers to another document or an unknown fact")
            require(isinstance(observation.get("text"), str), "invalid observation text")
            observation["tags"] = [tag]
            observation["observation_scopes"] = [[tag]]
            units.append(digest("observation\0" + observation["text"]))

    with zipfile.ZipFile(write_path, "w", compression=zipfile.ZIP_DEFLATED) as target:
        target.writestr("manifest.json", json.dumps(manifest, ensure_ascii=False))
        if doc:
            target.writestr(document_names[0], json.dumps(doc, ensure_ascii=False))
        if observations:
            target.writestr("observations.json", json.dumps(observations, ensure_ascii=False))
    return {
        "document": digest(body) if body is not None else None,
        "units": digest("\n".join(sorted(units))),
        "count": len(units),
    }


if __name__ == "__main__":
    print(json.dumps(prepare(Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3])))
