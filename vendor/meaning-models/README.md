# Meaning search models for the Windows installer

The Windows x64 installer ships both q8 CPU models. Download `meaning-models.zip` from the pinned
[GitHub release][release-asset].
`MEANING-MODELS-TAG` is a placeholder until the release is published. Use the published fixed tag in the URL and
in the manually dispatched installer job.

Extract the archive into this directory so `medium/` and `small/` are directly under `vendor/meaning-models/`.
Each has `config.json`, `tokenizer.json`, `tokenizer_config.json`, `onnx/model_quantized.onnx`, and `LICENSE`.
Run `node scripts/check-meaning-models.mjs vendor/meaning-models` before building. The installer copies the
payload to `resources/meaning-models` and the app loads it offline.

- `medium/` uses the q8 ONNX export and tokenizer files from [Xenova/e5-base-v2][medium-export],
  based on [intfloat/e5-base-v2](https://huggingface.co/intfloat/e5-base-v2)
  ([MIT license](https://github.com/microsoft/unilm/blob/master/LICENSE)).
- `small/` uses the q8 ONNX export and tokenizer files from
  [Snowflake/snowflake-arctic-embed-s][small-export]
  ([Apache-2.0 license](https://github.com/Snowflake-Labs/arctic-embed/blob/main/LICENSE)).

`SHA256SUMS` pins the eight runtime files by content. Include the full applicable license and copyright notices
as `LICENSE` in each model folder, including applicable upstream NOTICE text. These files travel with the models
and the installer's first page names both licenses. Only this README and the checksum manifest are kept in Git.

[small-export]: https://huggingface.co/Snowflake/snowflake-arctic-embed-s/tree/d3c1d2d433dd0fdc8e9ca01331a5f225639e798f

[medium-export]: https://huggingface.co/Xenova/e5-base-v2/tree/21f8d0e36fdfe76e6a023802dfb293fc6d750ad1
[release-asset]: https://github.com/Windrvnner-OSS/Punchlist-OSS/releases/download/MEANING-MODELS-TAG/meaning-models.zip
