import { test } from 'node:test'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const pythonPath = fileURLToPath(new URL('../assets/python', import.meta.url))

for (const suite of [
  'async_tools.py', 'describe.py', 'reference_nodes.py',
  'motion.py', 'joint_model.py', 'kinematics.py',
  'camera_geometry.py', 'camera_images.py', 'stereo_camera.py',
]) {
  test(suite, () => {
    execFileSync(process.env.PYTHON ?? 'python3', [fileURLToPath(new URL(suite, import.meta.url))], {
      env: { ...process.env, PYTHONPATH: pythonPath, PYTHONDONTWRITEBYTECODE: '1' },
    })
  })
}
