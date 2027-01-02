"""Local inference for the published synthetic review-search exercise only."""
import hashlib
import json
from pathlib import Path
import sys

import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer


def load_model(directory, number, checksums):
    model = directory / f"{number}-model_quantized.onnx"
    tokenizer = directory / f"{number}-tokenizer.json"
    for path in (model, tokenizer):
        if hashlib.sha256(path.read_bytes()).hexdigest() != checksums[path.name]:
            raise ValueError(f"Unexpected model asset: {path}")
    options = ort.SessionOptions()
    options.intra_op_num_threads = 1
    session = ort.InferenceSession(str(model), options, providers=["CPUExecutionProvider"])
    encoder = Tokenizer.from_file(str(tokenizer))
    encoder.no_truncation()
    return session, encoder


def infer(model, item):
    session, encoder = model
    encoded = encoder.encode(*item)
    fields = {"input_ids": encoded.ids, "attention_mask": encoded.attention_mask,
              "token_type_ids": encoded.type_ids}
    inputs = {arg.name: np.asarray([fields[arg.name]], dtype=np.int64)
              for arg in session.get_inputs()}
    return session.run(None, inputs)[0][0]


def embedding(model, text):
    vector = infer(model, (text,)).mean(axis=0)
    return vector / np.linalg.norm(vector)


def main():
    directory = Path(sys.argv[1])
    manifest = Path(__file__).with_name("SHA256SUMS")
    checksums = {}
    for line in manifest.read_text(encoding="utf-8").splitlines():
        digest, filename = line.split()
        checksums[filename] = digest
    dense = load_model(directory, 0, checksums)
    cross = load_model(directory, 1, checksums)
    data = json.load(sys.stdin)
    passages = data["passages"]
    vectors = np.stack([embedding(dense, text) for text in passages])
    results = []
    for query in data["queries"]:
        scores = vectors @ embedding(dense, query)
        # Independent pairs allow identical scores to be reused across candidate pools.
        logits = [float(infer(cross, (query, text)).item()) for text in passages]
        results.append({"dense": scores.tolist(), "cross": logits})
    print(json.dumps(results, allow_nan=False))


if __name__ == "__main__":
    main()
