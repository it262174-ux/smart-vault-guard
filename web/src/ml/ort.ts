// ============================================================
// ONNX Runtime Web の設定（アドバンス AI の YOLO で使う）
//   ・WebAssembly 版（GPU のないスマホでも動く）
//   ・.wasm は Vite が assets/ に入れる → 自分のサイトから配信（CSP 'self' のまま）
// ============================================================
import * as ort from 'onnxruntime-web/wasm'
import wasmUrl from 'onnxruntime-web/ort-wasm-simd-threaded.wasm?url'
import mjsUrl from 'onnxruntime-web/ort-wasm-simd-threaded.mjs?url'

ort.env.wasm.wasmPaths = { wasm: wasmUrl, mjs: mjsUrl }
ort.env.wasm.numThreads = 1 // マルチスレッドには特別なヘッダー（COOP/COEP）が必要なので 1 本で動かす

export { ort }
