# Meaning search models

Punchlist searches by meaning on the PC with two bundled models. `npm run cli:build` downloads them once from the
pinned [release][release-asset], checks every file against `SHA256SUMS`, and copies them into
`dist-cli/meaning-models/` beside the program. A later build reuses the files kept here after checking them again. The
build fails if a file is missing or does not match. `npm run models:verify` checks this folder on its own.

Each model folder has `config.json`, `tokenizer.json`, `tokenizer_config.json`, `onnx/model_quantized.onnx`, and
`LICENSE`. The licenses ship with the models.

- `medium/` uses the q8 ONNX export and tokenizer files from [Xenova/e5-base-v2][medium-export],
  based on [intfloat/e5-base-v2](https://huggingface.co/intfloat/e5-base-v2)
  ([MIT license](https://github.com/microsoft/unilm/blob/master/LICENSE)).
- `small/` uses the q8 ONNX export and tokenizer files from
  [Snowflake/snowflake-arctic-embed-s][small-export]
  ([Apache-2.0 license](https://github.com/Snowflake-Labs/arctic-embed/blob/main/LICENSE)).

`SHA256SUMS` pins the eight runtime files by content, so the release link is only where they are downloaded from.
Each model folder must also carry its `LICENSE`.
Only this README and `SHA256SUMS` are kept in Git.

[small-export]: https://huggingface.co/Snowflake/snowflake-arctic-embed-s/tree/d3c1d2d433dd0fdc8e9ca01331a5f225639e798f

[medium-export]: https://huggingface.co/Xenova/e5-base-v2/tree/21f8d0e36fdfe76e6a023802dfb293fc6d750ad1
[release-asset]: https://github.com/Windrvnner-OSS/Punchlist-OSS/releases/download/Meaning-Models-1/meaning-models.zip
