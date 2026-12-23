# A Comparative Performance Study of Modern Image Formats and Client-Side Deep Learning Super-Resolution in Web Applications

[![License](https://img.shields.io/badge/Academic%20Course%20Project-MIT%20%2F%20Research-blue.svg)](#)
[![Format](https://img.shields.io/badge/Paper-IEEE%20Transactions%20%2F%20IEEEtran-00629B.svg)](#)
[![Runtime](https://img.shields.io/badge/Browser%20ML-ONNX%20Runtime%20Web%20%28WASM%29-orange.svg)](#)
[![Python](https://img.shields.io/badge/Python-PyTorch%20%7C%20Jupyter-3776AB.svg)](#)

> **Master of Information Technology — Multimedia Systems Course Project**  
> **Authors:** Mohammed Al-Attar & Ashraf Maghari  
> **Repository:** `Final-multimedia-research-project` (`sr_web`)

---

## Overview

Modern web applications face a persistent systems trade-off between **payload size**, **perceptual image quality**, **client compute/memory cost**, and **main-thread responsiveness**. While prior work typically evaluates web codecs (JPEG, WebP, AVIF) in isolation or studies deep learning super-resolution (SR) purely offline, this project builds an end-to-end empirical testbed to measure when—if ever—transmitting downscaled low-resolution (LR) images plus browser-side SR outperforms direct high-resolution (`Direct_HR`) delivery.

Key multimedia and systems design choices integrated in this repository include:
* **YCbCr Luminance-Only SR Pipeline:** Neural inference operates on the luminance ($Y$) channel while chrominance ($Cb, Cr$) is upscaled via Bicubic interpolation to reduce compute overhead.
* **Custom & Pretrained ONNX Models:** Bicubic-anchored custom `ESPCN` and `FSRCNN` networks ($\times 2, \times 4$, opset 17, dynamic axes) alongside official pretrained baselines (`ESPCN_P`, `FSRCNN_P`).
* **Throttled Browser Telemetry:** End-to-end measurements across **Wi-Fi**, **4G**, and **3G** profiles, comparing **Main Thread** vs. **Web Worker** execution, `WebAssembly.Memory` footprint, and `requestAnimationFrame` / long-task ($>50\text{ ms}$) freezes.
* **Extended Systems & Security Experiments:** Equal-SSIM matched-quality rate-distortion analysis, **Client-Side vs. Server-Side SR** (including double-compression degradation), live concurrency scaling ($N = 1\text{--}100$), and dynamic `ClientResourceGuard` admission control.

---

## Dataset & Experimental Matrix

* **Standardized Corpus:** $24$ balanced $512 \times 512$ RGB PNG ground-truth images across three categories:
  * **Natural Photo** (`photo_01`–`photo_08`)
  * **Document / Text** (`doc_01`–`doc_08`)
  * **Logo / Graphics** (`logo_01`–`logo_08`)
* **Compression Grid:** `AVIF`, `WebP`, and `JPEG` at downscaling factors $\times 2$ ($256 \times 256$) and $\times 4$ ($128 \times 128$), evaluated at $Q \in \{50, 80\}$ for primary runs and dense $Q$ sweeps for Equal-SSIM curves.
* **Network Profiles:** Simulated **Wi-Fi**, **4G**, and **3G** bandwidth/RTT throttling with $R=5$ repeated end-to-end runs on the primary testbed (`Windows_8c_16GB`, Chrome 159 / Blink, ONNX Runtime Web 1.17.1 WASM).
* **Quality & Systems Metrics:** `MSE`, `PSNR` (RGB & Y-channel), `SSIM`, Sobel edge-preservation score, `bpp`, byte-weighted bandwidth savings, network/decode/inference latency, UI freeze / `max_frame_gap_ms`, long-task rate, `js_heap_mb`, and `wasm_mem_mb`.

---

## Repository Structure

```text
sr_web/
├── data/
│   ├── raw/                  # Original reference images
│   ├── raw_std/              # Standardized 512x512 ground-truth PNGs
│   ├── comp/                 # Compressed LR payloads (excluded from Git via .gitignore)
│   ├── out/                  # Offline SR reconstructions (excluded from Git via .gitignore)
│   ├── hr_comp/              # Compressed HR baselines (excluded from Git via .gitignore)
│   ├── browser_outputs/      # Lossless browser output captures (excluded from Git via .gitignore)
│   ├── train_raw/            # Training corpus & archive (excluded from Git via .gitignore)
│   └── public/pretrained/    # Pretrained model assets (.pb)
├── src/
│   ├── 01_build_sr_models.ipynb
│   ├── 02_prepare_dataset.ipynb
│   ├── 03_offline_evaluation.ipynb
│   ├── 04_web_benchmark_server_v7.ipynb
│   ├── 05_analysis_and_plots.ipynb
│   ├── 06_extended_experiments_v2.ipynb
│   ├── 07_web_concurrency_1_to_100.ipynb
│   ├── 08_multi_image_and_multipage_analysis_v8.ipynb
│   ├── res.ipynb
│   └── paper_evidence_pack.md
├── web/
│   ├── index.html            # Main interactive benchmark UI (v7.1 — Default All)
│   ├── concurrency.html      # Concurrency stress-test view
│   ├── multipage.html        # Multi-page session benchmark view
│   ├── benchmark.js          # End-to-end telemetry & harness
│   ├── concurrency.js        # Concurrency runner
│   ├── multipage.js          # Multi-page runner
│   ├── sr_worker.js          # Dedicated SR Web Worker
│   ├── multipage_worker.js   # Multi-page worker
│   ├── ycbcr_onnx.js         # YCbCr + ONNX Runtime Web inference
│   ├── style.css
│   └── models/               # Exported ONNX models & checkpoints (.onnx, .pt)
├── res/                      # CSV summaries, LaTeX tables (.tex), and 300 DPI figures (.png)
├── tex/
│   ├── main.tex              # IEEEtran manuscript
│   └── references.bib        # BibTeX references
└── .gitignore
```

---

## End-to-End Pipeline (Notebooks 01–08)

| Stage | Notebook | Primary Responsibility |
| :--- | :--- | :--- |
| **01** | `01_build_sr_models.ipynb` | Define, train, verify, and export custom & pretrained `ESPCN` / `FSRCNN` ONNX models. |
| **02** | `02_prepare_dataset.ipynb` | Standardize ground-truth images, generate compressed LR/HR assets, and compute savings. |
| **03** | `03_offline_evaluation.ipynb` | Compute `MSE`, `PSNR`, `SSIM`, Sobel edge scores, and rate-distortion curves. |
| **04** | `04_web_benchmark_server_v7.ipynb` | Serve throttled assets, run browser telemetry ($R=5$), and log `browser_metrics.csv`. |
| **05** | `05_analysis_and_plots.ipynb` | Merge quality + browser telemetry, generate 300 DPI figures, and export master tables. |
| **06** | `06_extended_experiments_v2.ipynb` | Evaluate Client vs. Server SR, double compression, and `ClientResourceGuard` checks. |
| **07** | `07_web_concurrency_1_to_100.ipynb` | Measure live browser concurrency scaling from $N=1$ to $100$ images. |
| **08** | `08_multi_image_and_multipage_analysis_v8.ipynb` | Analyze multi-image batches, multi-page sessions, and publication-ready tables. |

---

## Headline Findings (Verified in `res/` & `tex/`)

* **Quality vs. Direct Delivery:** `Direct_HR` remains the perceptual ceiling (mean $38.27\text{ dB}$ RGB PSNR, $0.973$ SSIM). At $\times 2$, `ESPCN` improves over RGB `Bicubic` ($+0.51$ to $+0.69\text{ dB}$), while YCbCr conversion alone introduces a slight penalty on `Bicubic_YCbCr`.
* **Equal-SSIM Reality Check:** Under matched perceptual quality (`Equal-SSIM` at $\times 2$), modern `AVIF` and high-quality `WebP` often leave little or no byte savings for LR+SR, whereas legacy `JPEG` retains positive matched-quality savings.
* **Network Crossover:** Client-side neural SR reduces total end-to-end time relative to `Direct_HR` primarily on **3G**, while **4G** and **Wi-Fi** generally favor direct delivery.
* **Responsiveness & Web Workers:** Running SR on the Main Thread triggers frequent $>50\text{ ms}$ long tasks; offloading to a dedicated **Web Worker** drastically cuts UI freeze gaps at a modest messaging overhead while keeping `WebAssembly.Memory` bounded.
* **Server-Side Double Compression:** Uncached CPU server-side SR adds server compute latency, inflates payloads upon re-encoding, and degrades quality relative to client-side reconstruction.
* **Admission Control:** `ClientResourceGuard` validates dimensions, scales, magic bytes, and activation memory budgets in microseconds before inference.

---

## Quickstart & Reproducibility

1. **Install dependencies** (Python 3.10+ recommended):
   ```bash
   pip install torch torchvision onnx onnxruntime pillow pillow-avif-plugin scikit-image pandas numpy matplotlib jupyter
   ```
2. **Run notebooks in order** from the repository root (`sr_web/`):
   * Execute `01` → `02` → `03` to produce models, compressed sets, and offline quality CSVs.
   * Launch `04_web_benchmark_server_v7.ipynb` to run the local throttled server and browser suite.
   * Execute `05` → `06` → `07` → `08` to regenerate figures, CSVs, and LaTeX tables in `res/`.
3. **Compile the manuscript:**
   ```bash
   cd tex
   pdflatex main.tex
   bibtex main
   pdflatex main.tex
   pdflatex main.tex
   ```

---

## Notes on Large Artifacts & Git Pushing

Heavy generated media (`data/comp/`, `data/out/`, `data/hr_comp/`, `data/browser_outputs/`, `data/train_raw/`, and backup folders) are excluded from standard Git commits to avoid `HTTP 408` / upload timeouts and GitHub's $100\text{ MB}$ file limit. If your course grader requires full media dumps or checkpoints, attach them as a versioned archive under **GitHub Releases** or switch the remote to **SSH** (`git@github.com:mhamadaaaaa/Final-multimedia-research-project.git`).

---

## References (Seed)

* Chlubna, T., & Zemčík, P. (2025). *Comparative survey of image compression methods across different pixel formats and bit depths*. Signal, Image and Video Processing, 19, 981.
* Dornauer, B., & Felderer, M. (2024). *Web image formats: Assessment of their real-world-usage and performance across popular web browsers*. PROFES / Springer.
* Sun, L., et al. (2021). *Lightweight image super-resolution via weighted multi-scale residual network*. IEEE/CAA Journal of Automatica Sinica.
* Wang, Z., Chen, J., & Hoi, S. C. H. (2021). *Deep learning for image super-resolution: A survey*. IEEE TPAMI.