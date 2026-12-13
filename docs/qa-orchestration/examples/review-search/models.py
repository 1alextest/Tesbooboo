"""Local inference for the published synthetic review-search exercise only."""
import hashlib
import json
from pathlib import Path
import sys

import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer


def load_model(directory, number, model_hash, tokenizer_hash):
    model = directory / f"{number}-model_quantized.onnx"
    tokenizer = directory / f"{number}-tokenizer.json"
    for path, expected in [(model, model_hash), (tokenizer, tokenizer_hash)]:
        if hashlib.sha256(path.read_bytes()).hexdigest() != expected:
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
    dense = load_model(directory, 0,
        "afdb6f1a0e45b715d0bb9b11772f032c399babd23bfc31fed1c170afc848bdb1",
        "da0e79933b9ed51798a3ae27893d3c5fa4a201126cef75586296df9b4d2c62a0")
    cross = load_model(directory, 1,
        "e9d8ebf845c413e981c175bfe49a3bfa9b3dcce2a3ba54875ee5df5a58639fbe",
        "d241a60d5e8f04cc1b2b3e9ef7a4921b27bf526d9f6050ab90f9267a1f9e5c66")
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
