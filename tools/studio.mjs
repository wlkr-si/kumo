export async function renderKumo() {
  await ba.session.reset({ width: 1280, height: 960, fps: 24 })
  const path = params.folder
  bpy.ops.wm.obj_import({
    filepath: `${path}/geometry.obj`,
    forward_axis: 'NEGATIVE_Z',
    up_axis: 'Y',
    use_split_objects: false,
    use_split_groups: true,
  })
  const models = Array.from(C.scene.objects).filter((o) => o.type === 'MESH')
  if (!models.length) throw new Error('No mesh was imported.')
  const palette = {
    wall: [0.36, 0.46, 0.48],
    floor: [0.62, 0.52, 0.42],
    table: [0.74, 0.33, 0.11],
    seat: [0.11, 0.43, 0.36],
    window: [0.41, 0.68, 0.79],
    door: [0.58, 0.44, 0.32],
    ceiling: [0.85, 0.83, 0.77],
    unknown: [0.69, 0.67, 0.59],
  }
  for (const o of models) {
    const label = Object.keys(palette).find((k) => o.name.toLowerCase().includes(k)) || 'unknown'
    const m = D.materials.new(`Kumo / ${label}`)
    m.diffuse_color = [...palette[label], 1]
    m.use_nodes = true
    const shader = m.node_tree.nodes.get('Principled BSDF')
    shader.inputs.get('Base Color').default_value = [...palette[label], 1]
    shader.inputs.get('Roughness').default_value = 0.8
    if (label === 'ceiling') o.hide_render = true
    o.data.materials.clear()
    o.data.materials.append(m)
    o.source_class = label
    o.capture_source = params.source
  }
  const lo = [Infinity, Infinity, Infinity],
    hi = [-Infinity, -Infinity, -Infinity]
  C.view_layer.update()
  for (const o of models) {
    for (const p of o.bound_box) {
      const q = o.matrix_world.matmul(Vector(p))
      for (let j = 0; j < 3; j++) {
        lo[j] = Math.min(lo[j], q[j])
        hi[j] = Math.max(hi[j], q[j])
      }
    }
  }
  const center = Vector(lo.map((v, k) => (v + hi[k]) / 2))
  const span = Math.max(...lo.map((v, k) => hi[k] - v), 0.1)
  const scene = C.scene
  scene.unit_settings.system = 'METRIC'
  scene.render.engine = 'BLENDER_EEVEE'
  scene.eevee.taa_render_samples = 48
  const world = D.worlds.new('Studio')
  scene.world = world
  world.use_nodes = true
  world.node_tree.nodes.get('Background').inputs.get('Color').default_value = [0.012, 0.016, 0.018, 1]
  const lens = D.cameras.new('Overview')
  lens.type = 'ORTHO'
  lens.ortho_scale = span * 1.82
  lens.clip_start = 0.005
  lens.clip_end = span * 20
  const cam = D.objects.new('Overview', lens)
  scene.collection.objects.link(cam)
  scene.camera = cam
  cam.location = center.add(Vector([1.6, -2.5, 1.55]).mul(span))
  cam.rotation_euler = center.sub(cam.location).to_track_quat('-Z', 'Y').to_euler()
  for (const [i, offset] of [
    [-0.5, -0.7, 1.35],
    [1.1, -0.25, 0.6],
  ].entries()) {
    const light = D.lights.new(`Softbox ${i}`, 'AREA')
    light.energy = (i ? 14 : 42) * span * span
    light.shape = 'DISK'
    light.size = span
    const o = D.objects.new(light.name, light)
    scene.collection.objects.link(o)
    o.location = center.add(Vector(offset).mul(span))
    o.rotation_euler = center.sub(o.location).to_track_quat('-Z', 'Y').to_euler()
  }
  C.view_layer.update()
  const check = await ba.scene.validate({})
  if (!check.ok) throw new Error(JSON.stringify(check.issues))
  const blend = `${path}/scene.blend`,
    png = `${path}/preview.png`
  await ba.session.save({ path: blend })
  const still = await ba.render.frame({ path: png, attach: 'none' })
  return {
    source: params.source,
    blend,
    png,
    meshObjects: models.map((o) => o.name),
    bounds: [lo, hi],
    meanLuma: still.stats.mean_luma,
    validation: check.ok,
  }
}
