# syntax=docker/dockerfile:1.7
# StemsAPI - Demucs (htdemucs) stem separation for the visualizer, and AST
# (AudioSet) with CLAP (larger_clap_general) to describe a track's style. CPU
# only, private network, one track at a time, run after an upload has finished.
FROM python:3.11-slim

ENV PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PYTHONPATH=/app/src \
    STEMS_MODEL=/opt/stems/955717e8-8726e21a.th \
    STEMS_MODEL_SHA256=8726e21a993978c7ba086d3872e7608d7d5bfca646ca4aca459ffda844faa8b4 \
    CLAP_MODEL_DIR=/opt/clap \
    CLAP_MODEL_SHA256=314eb00cce6ad68d25237b8446b659ccdb136ed4672c1bca470f142f72455026 \
    AST_MODEL_DIR=/opt/ast \
    AST_MODEL_SHA256=ae0c1e2ad4e1381d851fa9bf298ba13ebc9c5a914cdee2dbe427a6583869924d \
    HF_HUB_OFFLINE=1 \
    TRANSFORMERS_OFFLINE=1 \
    HF_HUB_DISABLE_TELEMETRY=1 \
    HF_HOME=/tmp/hf

RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# CPU build of torch from PyTorch's own index; the PyPI one bundles CUDA.
RUN pip install --index-url https://download.pytorch.org/whl/cpu torch==2.15.0

COPY requirements.txt requirements-ml.txt requirements-clap.txt ./
RUN pip install -r requirements.txt \
 && pip install --no-deps -r requirements-ml.txt \
 && pip install cloudpickle==3.1.2 retrying==1.4.2 submitit==1.5.4 \
 && pip install -r requirements-clap.txt

# The htdemucs weights, checked against a pinned hash: the build fails rather
# than ship anything else, and the service checks it again before loading.
ADD --checksum=sha256:8726e21a993978c7ba086d3872e7608d7d5bfca646ca4aca459ffda844faa8b4 \
    https://dl.fbaipublicfiles.com/demucs/hybrid_transformer/955717e8-8726e21a.th /opt/stems/955717e8-8726e21a.th

# CLAP at one pinned revision, every file checked the same way. The service
# runs offline, so these are the only model files it can ever load.
ADD --checksum=sha256:314eb00cce6ad68d25237b8446b659ccdb136ed4672c1bca470f142f72455026 \
    https://huggingface.co/laion/larger_clap_general/resolve/ada0c23a36c4e8582805bb38fec3905903f18b41/pytorch_model.bin /opt/clap/pytorch_model.bin
ADD --checksum=sha256:6268f76a067e3104bf9001e97d7dcc0fcfb16f3086cfb478ee72d95900d7fc1d \
    https://huggingface.co/laion/larger_clap_general/resolve/ada0c23a36c4e8582805bb38fec3905903f18b41/config.json /opt/clap/config.json
ADD --checksum=sha256:9739f58296aa6f9ac18008fd0150fb2649bc554985fbde86d0a4041c882ac753 \
    https://huggingface.co/laion/larger_clap_general/resolve/ada0c23a36c4e8582805bb38fec3905903f18b41/preprocessor_config.json /opt/clap/preprocessor_config.json
ADD --checksum=sha256:1ce1664773c50f3e0cc8842619a93edc4624525b728b188a9e0be33b7726adc5 \
    https://huggingface.co/laion/larger_clap_general/resolve/ada0c23a36c4e8582805bb38fec3905903f18b41/merges.txt /opt/clap/merges.txt
ADD --checksum=sha256:ed19656ea1707df69134c4af35c8ceda2cc9860bf2c3495026153a133670ab5e \
    https://huggingface.co/laion/larger_clap_general/resolve/ada0c23a36c4e8582805bb38fec3905903f18b41/vocab.json /opt/clap/vocab.json
ADD --checksum=sha256:dc239041d98de27ffc3975473a1a23e3db4c937b23c138c38bbc66588bd247e5 \
    https://huggingface.co/laion/larger_clap_general/resolve/ada0c23a36c4e8582805bb38fec3905903f18b41/tokenizer.json /opt/clap/tokenizer.json
ADD --checksum=sha256:e2eb445cfdbf4711de620cbdf10478b0423950799e85652d9f28da47066ab86d \
    https://huggingface.co/laion/larger_clap_general/resolve/ada0c23a36c4e8582805bb38fec3905903f18b41/tokenizer_config.json /opt/clap/tokenizer_config.json
ADD --checksum=sha256:06e405a36dfe4b9604f484f6a1e619af1a7f7d09e34a8555eb0b77b66318067f \
    https://huggingface.co/laion/larger_clap_general/resolve/ada0c23a36c4e8582805bb38fec3905903f18b41/special_tokens_map.json /opt/clap/special_tokens_map.json

# AST fine tuned on AudioSet (BSD 3 clause), same pinning.
ADD --checksum=sha256:ae0c1e2ad4e1381d851fa9bf298ba13ebc9c5a914cdee2dbe427a6583869924d \
    https://huggingface.co/MIT/ast-finetuned-audioset-10-10-0.4593/resolve/f826b80d28226b62986cc218e5cec390b1096902/model.safetensors /opt/ast/model.safetensors
ADD --checksum=sha256:a93d525511d77e8ecc933d09674b85099815bbbb417c228a4edd655e252fb9ff \
    https://huggingface.co/MIT/ast-finetuned-audioset-10-10-0.4593/resolve/f826b80d28226b62986cc218e5cec390b1096902/config.json /opt/ast/config.json
ADD --checksum=sha256:8d04ba5a9c6fca5d39d0de2b1fd05ecf79deb589fbba279728bbebac39934231 \
    https://huggingface.co/MIT/ast-finetuned-audioset-10-10-0.4593/resolve/f826b80d28226b62986cc218e5cec390b1096902/preprocessor_config.json /opt/ast/preprocessor_config.json

COPY src ./src

# ADD from a URL leaves the weights readable by root only. Root keeps them so
# the service can read but never change them.
RUN useradd -r -u 10002 stems && chown -R stems:stems /app \
 && chmod 0755 /opt/stems /opt/clap /opt/ast \
 && chmod 0444 /opt/stems/955717e8-8726e21a.th /opt/clap/* /opt/ast/*
USER stems

# Load every model as the user that serves them, so a broken install or weights
# it can't read fail the build and not the first upload.
RUN python -c "import separator, os; separator.load_model(os.environ['STEMS_MODEL'], os.environ['STEMS_MODEL_SHA256']); print('htdemucs ok')" \
 && python -c "import describe, os; e = os.environ; describe.Describer(e['CLAP_MODEL_DIR'], e['CLAP_MODEL_SHA256'], e['AST_MODEL_DIR'], e['AST_MODEL_SHA256'], 1); print('ast and clap ok')"

EXPOSE 3010
# Lowest CPU priority: uploads and playback always come first.
CMD ["nice", "-n", "15", "python", "src/main.py"]
