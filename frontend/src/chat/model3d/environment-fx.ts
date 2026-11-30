import * as THREE from 'three'

export type LightingPreset = 'studio' | 'contrast_warm_cool' | 'rain_night' | 'neutral' | 'none'
export type ToneMappingMode = 'aces' | 'agx' | 'neutral'
export type WeatherMode = 'clear' | 'rain'

export interface SceneEnvironmentSettings {
  lightingPreset?: LightingPreset
  toneMapping?: ToneMappingMode
  exposure?: number
  weather?: WeatherMode
  rainIntensity?: number
  surfaceWetness?: number
  groundReflection?: boolean
  puddleCoverage?: number
}

interface LightRigColors {
  sky: number
  ground: number
  hemiIntensity: number
  keyColor: number
  keyIntensity: number
  keyPos: [number, number, number]
  fillColor: number
  fillIntensity: number
  fillPos: [number, number, number]
  rimColor: number
  rimIntensity: number
  rimPos: [number, number, number]
  envIntensity: number
}

const RIG_PRESETS: Record<Exclude<LightingPreset, 'none'>, LightRigColors> = {
  studio: {
    sky: 0xeef4ff, ground: 0x2b303a, hemiIntensity: 0.52,
    keyColor: 0xffebd6, keyIntensity: 1.35, keyPos: [6.5, 10, 7.5],
    fillColor: 0x9ec2ff, fillIntensity: 0.60, fillPos: [-7.5, 5.5, -5.5],
    rimColor: 0xd6e8ff, rimIntensity: 0.58, rimPos: [-3.5, 6.5, -8.5],
    envIntensity: 0.85,
  },
  contrast_warm_cool: {
    sky: 0x9bbcff, ground: 0x1e222b, hemiIntensity: 0.42,
    keyColor: 0xffa652, keyIntensity: 2.15, keyPos: [6.8, 9.2, 6.4],
    fillColor: 0x5c96ff, fillIntensity: 0.95, fillPos: [-8.0, 6.2, -4.5],
    rimColor: 0x8ad4ff, rimIntensity: 1.28, rimPos: [-3.2, 5.8, -8.8],
    envIntensity: 1.15,
  },
  rain_night: {
    sky: 0x6f98df, ground: 0x121722, hemiIntensity: 0.36,
    keyColor: 0xff983f, keyIntensity: 2.35, keyPos: [6.4, 8.8, 5.8],
    fillColor: 0x4d88ff, fillIntensity: 1.05, fillPos: [-7.8, 6.8, -4.2],
    rimColor: 0x66ccff, rimIntensity: 1.45, rimPos: [-3.4, 5.2, -8.4],
    envIntensity: 1.25,
  },
  neutral: {
    sky: 0xffffff, ground: 0x404040, hemiIntensity: 0.55,
    keyColor: 0xffffff, keyIntensity: 1.15, keyPos: [6, 10, 8],
    fillColor: 0xd8e4ff, fillIntensity: 0.42, fillPos: [-7, 4, -6],
    rimColor: 0xffffff, rimIntensity: 0.32, rimPos: [-3, 6, -8],
    envIntensity: 0.72,
  },
}

export function resolveEffectiveWetness(settings?: SceneEnvironmentSettings): number {
  if (!settings) return 0
  if (typeof settings.surfaceWetness === 'number' && Number.isFinite(settings.surfaceWetness)) {
    return Math.max(0, Math.min(1, settings.surfaceWetness))
  }
  if (settings.weather === 'rain') {
    const rain = typeof settings.rainIntensity === 'number' ? settings.rainIntensity : 0.65
    return Math.max(0, Math.min(1, rain * 0.68))
  }
  return 0
}

export function isAnimatedEnvironment(settings?: SceneEnvironmentSettings): boolean {
  if (!settings) return false
  const rain = settings.weather === 'rain' && (settings.rainIntensity ?? 0.65) > 0.001
  const wet = resolveEffectiveWetness(settings) > 0.001 && settings.weather === 'rain'
  return rain || wet
}

export class ViewportEnvironmentFX {
  // No class-field initializers: keeps safari15 build free of shared `_defineProperty` helpers.
  private readonly renderer: THREE.WebGLRenderer | undefined
  private readonly scene: THREE.Scene
  private readonly hemiLight: THREE.HemisphereLight
  private readonly keyLight: THREE.DirectionalLight
  private readonly fillLight: THREE.DirectionalLight
  private readonly rimLight: THREE.DirectionalLight
  private readonly envCache: Map<string, THREE.WebGLRenderTarget>
  private readonly wetUniforms: {
    uWetTime: { value: number }
    uWetAmount: { value: number }
    uWetSlide: { value: number }
  }
  private groundMesh: THREE.Mesh | null
  private groundMat: THREE.ShaderMaterial | null
  private reflectTarget: THREE.WebGLRenderTarget | null
  private reflectCam: THREE.PerspectiveCamera | null
  private texMatrix: THREE.Matrix4
  private rainLines: THREE.LineSegments | null
  private rainGeo: THREE.BufferGeometry | null
  private rainSeeds: Float32Array | null
  private activeGroundReflection: boolean
  private activeRainIntensity: number
  private currentTimeSeconds: number

  constructor(renderer: THREE.WebGLRenderer | undefined, scene: THREE.Scene) {
    this.renderer = renderer
    this.scene = scene
    this.envCache = new Map()
    this.wetUniforms = {
      uWetTime: { value: 0 },
      uWetAmount: { value: 0 },
      uWetSlide: { value: 0 },
    }
    this.groundMesh = null
    this.groundMat = null
    this.reflectTarget = null
    this.reflectCam = null
    this.texMatrix = new THREE.Matrix4()
    this.rainLines = null
    this.rainGeo = null
    this.rainSeeds = null
    this.activeGroundReflection = false
    this.activeRainIntensity = 0
    this.currentTimeSeconds = 0

    this.hemiLight = new THREE.HemisphereLight(0xeef4ff, 0x2b303a, 0.52)
    this.keyLight = new THREE.DirectionalLight(0xffebd6, 1.35)
    this.keyLight.position.set(6.5, 10, 7.5)
    this.fillLight = new THREE.DirectionalLight(0x9ec2ff, 0.60)
    this.fillLight.position.set(-7.5, 5.5, -5.5)
    this.rimLight = new THREE.DirectionalLight(0xd6e8ff, 0.58)
    this.rimLight.position.set(-3.5, 6.5, -8.5)
    this.scene.add(this.hemiLight, this.keyLight, this.fillLight, this.rimLight)
  }

  get defaultLights(): THREE.Light[] {
    return [this.hemiLight, this.keyLight, this.fillLight, this.rimLight]
  }

  applySettings(settings: SceneEnvironmentSettings | undefined, hasExplicitLights: boolean): boolean {
    const explicitPreset = settings?.lightingPreset
    const effectivePreset: LightingPreset = explicitPreset ?? (hasExplicitLights ? 'none' : 'studio')

    // 1. Default light rig colors & visibility
    const showDefaultLights = !hasExplicitLights && effectivePreset !== 'none'
    for (const light of this.defaultLights) light.visible = showDefaultLights
    if (effectivePreset !== 'none') {
      const rig = RIG_PRESETS[effectivePreset] ?? RIG_PRESETS.studio
      this.hemiLight.color.setHex(rig.sky)
      this.hemiLight.groundColor.setHex(rig.ground)
      this.hemiLight.intensity = rig.hemiIntensity
      this.keyLight.color.setHex(rig.keyColor)
      this.keyLight.intensity = rig.keyIntensity
      this.keyLight.position.set(...rig.keyPos)
      this.fillLight.color.setHex(rig.fillColor)
      this.fillLight.intensity = rig.fillIntensity
      this.fillLight.position.set(...rig.fillPos)
      this.rimLight.color.setHex(rig.rimColor)
      this.rimLight.intensity = rig.rimIntensity
      this.rimLight.position.set(...rig.rimPos)
      this.scene.environmentIntensity = rig.envIntensity
    }

    // 2. Tone mapping, exposure & procedural studio PMREM environment
    if (this.renderer) {
      const tm = settings?.toneMapping ?? 'aces'
      this.renderer.toneMapping = tm === 'agx'
        ? (THREE.AgXToneMapping ?? THREE.ACESFilmicToneMapping)
        : tm === 'neutral'
          ? (THREE.NeutralToneMapping ?? THREE.ACESFilmicToneMapping)
          : THREE.ACESFilmicToneMapping
      const exposure = typeof settings?.exposure === 'number' && Number.isFinite(settings.exposure)
        ? Math.max(0.05, Math.min(10, settings.exposure))
        : 1.0
      this.renderer.toneMappingExposure = exposure

      if (effectivePreset === 'none') {
        this.scene.environment = null
      } else {
        this.scene.environment = this.ensureEnvironmentTexture(effectivePreset)
      }
    }

    // 3. Dynamic surface wetness & raindrop shader state
    const prevWetActive = this.wetUniforms.uWetAmount.value > 0.001
    const nextWet = resolveEffectiveWetness(settings)
    const isRain = settings?.weather === 'rain'
    const rainIntensity = isRain
      ? Math.max(0, Math.min(1, settings?.rainIntensity ?? 0.65))
      : 0
    this.wetUniforms.uWetAmount.value = nextWet
    this.wetUniforms.uWetSlide.value = isRain ? 1.0 : 0.0
    this.activeRainIntensity = rainIntensity

    // 4. Planar puddle reflection ground & falling rain streaks
    const wantGround = settings?.groundReflection === true
    this.activeGroundReflection = wantGround
    if (wantGround && this.renderer) {
      this.ensureGroundReflector()
      if (this.groundMesh && this.groundMat) {
        this.groundMesh.visible = true
        this.groundMat.uniforms.uPuddleCoverage.value = Math.max(0, Math.min(1, settings?.puddleCoverage ?? 0.58))
        this.groundMat.uniforms.uRain.value = rainIntensity
      }
    } else if (this.groundMesh) {
      this.groundMesh.visible = false
    }

    if (rainIntensity > 0.001 && this.renderer) {
      this.ensureRainStreaks()
      if (this.rainLines) {
        this.rainLines.visible = true
        ;(this.rainLines.material as THREE.LineBasicMaterial).opacity = 0.08 + 0.24 * rainIntensity
        this.updateRainPositions(this.currentTimeSeconds)
      }
    } else if (this.rainLines) {
      this.rainLines.visible = false
    }

    const nextWetActive = nextWet > 0.001
    return prevWetActive !== nextWetActive
  }

  /** Attach or remove dynamic surface raindrop/wetness shader hook on a standard PBR material. */
  syncMaterialShader(material: THREE.MeshStandardMaterial): void {
    const active = this.wetUniforms.uWetAmount.value > 0.001
    const tag = active ? 'klaus-wet-surface-v1' : 'standard'
    if (material.userData.wetShaderTag === tag) return
    material.userData.wetShaderTag = tag
    if (!active) {
      material.customProgramCacheKey = () => 'standard'
      material.onBeforeCompile = () => {}
      material.needsUpdate = true
      return
    }
    const uniforms = this.wetUniforms
    material.customProgramCacheKey = () => 'klaus-wet-surface-v1'
    material.onBeforeCompile = shader => {
      shader.uniforms.uWetTime = uniforms.uWetTime
      shader.uniforms.uWetAmount = uniforms.uWetAmount
      shader.uniforms.uWetSlide = uniforms.uWetSlide
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vKlausWetPos;\nvarying vec3 vKlausWetNorm;')
        .replace('#include <worldpos_vertex>', '#include <worldpos_vertex>\nvKlausWetPos = (modelMatrix * vec4(transformed, 1.0)).xyz;\nvKlausWetNorm = normalize(mat3(modelMatrix) * objectNormal);')
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', `#include <common>
          uniform float uWetTime;
          uniform float uWetAmount;
          uniform float uWetSlide;
          varying vec3 vKlausWetPos;
          varying vec3 vKlausWetNorm;
          float klausWetHash(vec2 p) {
            p = fract(p * vec2(234.34, 435.345));
            p += dot(p, p + 34.23);
            return fract(p.x * p.y);
          }
          vec3 klausEvalWetDrops(vec3 wp, vec3 wn, float t, float amount, float slide) {
            vec2 uv = abs(wn.x) > abs(wn.z) ? wp.zy : wp.xy;
            vec2 g1 = uv * 85.0;
            vec2 id1 = floor(g1), f1 = fract(g1) - 0.5;
            float h1 = klausWetHash(id1);
            vec2 off1 = (vec2(klausWetHash(id1 + 4.1), klausWetHash(id1 + 9.3)) - 0.5) * 0.44;
            float d1 = length(f1 - off1);
            float bead = step(0.42, h1) * smoothstep(0.24, 0.04, d1);

            float animT = t * slide;
            vec2 g2 = vec2(uv.x * 44.0, uv.y * 13.0 + animT * 0.55);
            vec2 id2 = floor(g2), f2 = fract(g2) - 0.5;
            float h2 = klausWetHash(vec2(id2.x, floor(uv.y * 3.0)));
            vec2 p2 = vec2(f2.x + sin(uv.y * 36.0 + h2 * 6.2) * 0.12, fract(uv.y * 13.0 + animT * 0.55) - 0.5);
            float d2 = length(p2 * vec2(1.0, 0.52));
            float streak = step(0.60, h2) * smoothstep(0.22, 0.02, d2) * (1.0 - abs(wn.y) * 0.65) * slide;

            float upCatch = smoothstep(-0.25, 0.85, wn.y);
            float w = clamp((bead * (0.45 + 0.55 * upCatch) + streak * 0.95) * amount, 0.0, 1.0);
            vec2 grad = (f1 - off1) * bead * 2.4 + p2 * streak * 2.0;
            return vec3(grad, w);
          }`)
        .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>
          vec3 klausWetSample = klausEvalWetDrops(vKlausWetPos, normalize(vKlausWetNorm), uWetTime, uWetAmount, uWetSlide);
          roughnessFactor = mix(roughnessFactor, 0.045, klausWetSample.z * 0.88);`)
        .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
          normal = normalize(normal + vec3(klausWetSample.x, klausWetSample.y, 0.0) * 0.22 * klausWetSample.z);`)
    }
    material.needsUpdate = true
  }

  setTime(seconds: number): void {
    this.currentTimeSeconds = seconds
    this.wetUniforms.uWetTime.value = seconds
    if (this.groundMat) this.groundMat.uniforms.uTime.value = seconds
    if (this.rainLines?.visible) this.updateRainPositions(seconds)
  }

  /** Execute offscreen planar reflection pass immediately prior to main scene rasterization. */
  renderPrePass(camera: THREE.PerspectiveCamera): void {
    if (!this.renderer || !this.activeGroundReflection || !this.groundMesh?.visible || !this.reflectTarget || !this.reflectCam) return
    if (camera.position.y <= 0.005) return

    const wasGroundVisible = this.groundMesh.visible
    const wasRainVisible = this.rainLines?.visible ?? false
    const hiddenHelpers: THREE.Object3D[] = []
    this.scene.traverse(obj => {
      if (obj.userData.editorHelper && obj.visible) {
        obj.visible = false
        hiddenHelpers.push(obj)
      }
    })
    this.groundMesh.visible = false
    if (this.rainLines) this.rainLines.visible = false

    const reflCam = this.reflectCam
    reflCam.copy(camera)
    reflCam.clearViewOffset()
    camera.updateMatrixWorld()
    const worldPos = new THREE.Vector3().setFromMatrixPosition(camera.matrixWorld)
    const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(camera.getWorldQuaternion(new THREE.Quaternion()))
    const lookTarget = worldPos.clone().add(forward)
    reflCam.position.set(worldPos.x, -worldPos.y, worldPos.z)
    reflCam.up.set(0, 1, 0)
    reflCam.lookAt(lookTarget.x, -lookTarget.y, lookTarget.z)
    reflCam.updateMatrixWorld()
    reflCam.updateProjectionMatrix()

    this.texMatrix.set(
      0.5, 0.0, 0.0, 0.5,
      0.0, 0.5, 0.0, 0.5,
      0.0, 0.0, 0.5, 0.5,
      0.0, 0.0, 0.0, 1.0,
    )
    this.texMatrix.multiply(reflCam.projectionMatrix)
    this.texMatrix.multiply(reflCam.matrixWorldInverse)

    // Oblique near-plane clipping at y = 0
    const plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0).applyMatrix4(reflCam.matrixWorldInverse)
    const clipPlane = new THREE.Vector4(plane.normal.x, plane.normal.y, plane.normal.z, plane.constant)
    const proj = reflCam.projectionMatrix
    const q = new THREE.Vector4(
      (Math.sign(clipPlane.x) + proj.elements[8]) / proj.elements[0],
      (Math.sign(clipPlane.y) + proj.elements[9]) / proj.elements[5],
      -1.0,
      (1.0 + proj.elements[10]) / proj.elements[14],
    )
    clipPlane.multiplyScalar(2.0 / clipPlane.dot(q))
    proj.elements[2] = clipPlane.x
    proj.elements[6] = clipPlane.y
    proj.elements[10] = clipPlane.z + 1.0 - 0.0005
    proj.elements[14] = clipPlane.w

    const previousTarget = this.renderer.getRenderTarget()
    this.renderer.setRenderTarget(this.reflectTarget)
    this.renderer.clear()
    this.renderer.render(this.scene, reflCam)
    this.renderer.setRenderTarget(previousTarget)

    this.groundMesh.visible = wasGroundVisible
    if (this.rainLines) this.rainLines.visible = wasRainVisible
    for (const helper of hiddenHelpers) helper.visible = true
  }

  private ensureEnvironmentTexture(preset: Exclude<LightingPreset, 'none'>): THREE.Texture {
    const cached = this.envCache.get(preset)
    if (cached) return cached.texture
    const pmrem = new THREE.PMREMGenerator(this.renderer!)
    const stage = new THREE.Scene()
    const isDark = preset === 'rain_night' || preset === 'contrast_warm_cool'
    stage.background = new THREE.Color(isDark ? 0x070b13 : 0x181c24)

    const addPanel = (hex: number, gain: number, pos: [number, number, number], size: [number, number]) => {
      const mesh = new THREE.Mesh(
        new THREE.PlaneGeometry(size[0], size[1]),
        new THREE.MeshBasicMaterial({ color: new THREE.Color(hex).multiplyScalar(gain), side: THREE.DoubleSide }),
      )
      mesh.position.set(pos[0], pos[1], pos[2])
      mesh.lookAt(0, 0, 0)
      stage.add(mesh)
    }

    if (preset === 'rain_night') {
      addPanel(0xff9638, 8.5, [6, 4.5, 4.5], [4.4, 1.8])
      addPanel(0x4c90ff, 6.2, [-6, 6.0, -2.5], [5.8, 2.4])
      addPanel(0x7ad8ff, 7.5, [-2.5, 3.2, -6.5], [5.2, 1.2])
      addPanel(0xffaa58, 3.2, [3.5, -1.2, -5.0], [2.4, 0.8])
    } else if (preset === 'contrast_warm_cool') {
      addPanel(0xffa855, 7.5, [6, 5.0, 5.0], [4.6, 2.2])
      addPanel(0x629cff, 5.6, [-6, 5.5, -3.0], [5.4, 2.6])
      addPanel(0x9ee0ff, 6.8, [-2.0, 3.8, -6.5], [4.8, 1.3])
      addPanel(0x2a3342, 1.4, [0, -6.0, 0], [10, 10])
    } else if (preset === 'neutral') {
      addPanel(0xffffff, 4.8, [6, 6, 5], [5.0, 3.0])
      addPanel(0xdce8ff, 3.2, [-6, 5, -4], [5.5, 3.2])
      addPanel(0xffffff, 3.8, [-1, 5, -7], [4.5, 1.5])
    } else {
      // Default 'studio': balanced warm-key + cool-fill softbox stage so metals reflect crisp bands
      addPanel(0xffe8cf, 5.6, [6, 5.8, 5.2], [4.8, 2.6])
      addPanel(0xa8c8ff, 3.8, [-6, 5.2, -3.5], [5.2, 2.8])
      addPanel(0xd8ecff, 4.6, [-2, 4.5, -6.8], [4.6, 1.4])
      addPanel(0x252a34, 1.2, [0, -6.0, 0], [10, 10])
    }

    const target = pmrem.fromScene(stage, 0.03)
    pmrem.dispose()
    stage.traverse(obj => {
      const m = obj as THREE.Mesh
      if (m.isMesh) {
        m.geometry.dispose()
        ;(m.material as THREE.Material).dispose()
      }
    })
    this.envCache.set(preset, target)
    return target.texture
  }

  private ensureGroundReflector(): void {
    if (this.groundMesh) return
    this.reflectTarget = new THREE.WebGLRenderTarget(1024, 1024, {
      type: THREE.HalfFloatType,
      minFilter: THREE.LinearMipmapLinearFilter,
      magFilter: THREE.LinearFilter,
      generateMipmaps: true,
    })
    this.reflectCam = new THREE.PerspectiveCamera()
    this.groundMat = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uRain: { value: 0 },
        uPuddleCoverage: { value: 0.58 },
        uReflectTex: { value: this.reflectTarget.texture },
        uTexMatrix: { value: this.texMatrix },
      },
      vertexShader: `
        uniform mat4 uTexMatrix;
        varying vec3 vWorldPos;
        varying vec4 vReflUv;
        void main() {
          vec4 wp = modelMatrix * vec4(position, 1.0);
          vWorldPos = wp.xyz;
          vReflUv = uTexMatrix * wp;
          gl_Position = projectionMatrix * viewMatrix * wp;
        }
      `,
      fragmentShader: `
        uniform float uTime;
        uniform float uRain;
        uniform float uPuddleCoverage;
        uniform sampler2D uReflectTex;
        varying vec3 vWorldPos;
        varying vec4 vReflUv;

        float hash21(vec2 p) {
          p = fract(p * vec2(123.34, 456.21));
          p += dot(p, p + 45.32);
          return fract(p.x * p.y);
        }
        float noise(vec2 p) {
          vec2 i = floor(p), f = fract(p);
          f = f * f * (3.0 - 2.0 * f);
          return mix(mix(hash21(i), hash21(i + vec2(1.0, 0.0)), f.x),
                     mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), f.x), f.y);
        }
        float fbm(vec2 p) {
          float v = 0.0, a = 0.5;
          for (int i = 0; i < 5; i++) { v += a * noise(p); p *= 2.04; a *= 0.5; }
          return v;
        }
        vec2 evalRipples(vec2 wp, float t) {
          vec2 sum = vec2(0.0);
          for (int layer = 0; layer < 3; layer++) {
            float scale = 4.2 + float(layer) * 2.8;
            vec2 uv = wp * scale + float(layer) * 17.3;
            vec2 cell = floor(uv);
            vec2 f = fract(uv) - 0.5;
            float h = hash21(cell + float(layer) * 91.7);
            float phase = fract(t * 0.85 + h);
            float rad = phase * 0.46;
            float d = length(f - (vec2(hash21(cell + 3.1), hash21(cell + 8.7)) - 0.5) * 0.35);
            float ring = sin((d - rad) * 56.0) * smoothstep(0.45, 0.0, d) * (1.0 - phase) * smoothstep(0.0, 0.06, d);
            sum += normalize(f + 1e-4) * ring;
          }
          return sum;
        }
        void main() {
          vec2 wp = vWorldPos.xz;
          float macro = fbm(wp * 0.85 + 2.4);
          float grit = fbm(wp * 18.0);
          float centerBasin = smoothstep(3.2, 0.4, length(wp));
          float threshold = 1.0 - clamp(uPuddleCoverage, 0.0, 1.0);
          float puddle = smoothstep(threshold - 0.15, threshold + 0.18, macro * 0.72 + centerBasin * 0.42);

          vec2 ripple = evalRipples(wp, uTime) * uRain * puddle;
          vec3 N = normalize(vec3(
            (grit - 0.5) * (1.0 - puddle * 0.92) * 0.22 + ripple.x * 0.14,
            1.0,
            (noise(wp * 21.0 + 5.0) - 0.5) * (1.0 - puddle * 0.92) * 0.22 + ripple.y * 0.14
          ));

          vec3 V = normalize(cameraPosition - vWorldPos);
          float ndv = max(dot(N, V), 0.001);
          float fresnel = 0.03 + 0.97 * pow(1.0 - ndv, 4.2);

          vec2 projUv = vReflUv.xy / max(vReflUv.w, 1e-4);
          vec2 distort = N.xz * (0.032 + 0.045 * (1.0 - puddle));
          vec3 reflSharp = texture2D(uReflectTex, clamp(projUv + distort, 0.002, 0.998)).rgb;
          vec3 reflBlur  = texture2D(uReflectTex, clamp(projUv + distort * 2.2, 0.002, 0.998), 3.0).rgb;
          vec3 refl = mix(reflBlur * 0.42, reflSharp, puddle);

          vec3 dryStone = vec3(0.045, 0.050, 0.060) * (0.78 + 0.45 * grit);
          vec3 wetStone = dryStone * 0.36;
          vec3 base = mix(dryStone, wetStone, clamp(puddle + uRain * 0.35, 0.0, 1.0));

          float reflWeight = mix(0.14, 0.93, puddle) * mix(0.36, 1.0, fresnel);
          vec3 col = mix(base, refl, clamp(reflWeight, 0.0, 0.96));
          float edgeFade = smoothstep(17.5, 5.5, length(wp));
          gl_FragColor = vec4(col, edgeFade);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }
      `,
      transparent: true,
    })
    const geo = new THREE.PlaneGeometry(36, 36)
    this.groundMesh = new THREE.Mesh(geo, this.groundMat)
    this.groundMesh.rotation.x = -Math.PI / 2
    this.groundMesh.position.y = -0.0005
    this.groundMesh.renderOrder = -1
    this.groundMesh.userData.environmentFx = true
    this.scene.add(this.groundMesh)
  }

  private ensureRainStreaks(): void {
    if (this.rainLines) return
    const count = 800
    this.rainGeo = new THREE.BufferGeometry()
    const positions = new Float32Array(count * 6)
    this.rainSeeds = new Float32Array(count)
    for (let i = 0; i < count; i++) {
      const h = Math.sin(i * 12.9898 + 78.233) * 43758.5453
      this.rainSeeds[i] = h - Math.floor(h)
    }
    this.rainGeo.setAttribute('position', new THREE.BufferAttribute(positions, 3))
    const mat = new THREE.LineBasicMaterial({
      color: 0xa6c8ff,
      transparent: true,
      opacity: 0.22,
      depthWrite: false,
    })
    this.rainLines = new THREE.LineSegments(this.rainGeo, mat)
    this.rainLines.frustumCulled = false
    this.rainLines.userData.environmentFx = true
    this.scene.add(this.rainLines)
    this.updateRainPositions(0)
  }

  private updateRainPositions(t: number): void {
    if (!this.rainGeo || !this.rainSeeds) return
    const pos = this.rainGeo.getAttribute('position') as THREE.BufferAttribute
    const arr = pos.array as Float32Array
    const count = this.rainSeeds.length
    for (let i = 0; i < count; i++) {
      const s = this.rainSeeds[i]!
      const sx = (((s * 97.31) % 1) - 0.5) * 14.0
      const sz = (((s * 241.17) % 1) - 0.5) * 14.0
      const heightSpan = 9.0
      const y = heightSpan - (((t * (5.5 + s * 3.0) + s * 17.0) % heightSpan))
      const wind = (heightSpan - y) * 0.08
      const o = i * 6
      arr[o] = sx - wind
      arr[o + 1] = y - 0.5
      arr[o + 2] = sz
      arr[o + 3] = sx - wind - 0.045
      arr[o + 4] = y - 0.5 - 0.34
      arr[o + 5] = sz - 0.02
    }
    pos.needsUpdate = true
  }

  dispose(): void {
    if (this.scene.environment) this.scene.environment = null
    for (const rt of this.envCache.values()) rt.dispose()
    this.envCache.clear()
    if (this.reflectTarget) { this.reflectTarget.dispose(); this.reflectTarget = null }
    if (this.groundMesh) {
      this.groundMesh.removeFromParent()
      this.groundMesh.geometry.dispose()
      this.groundMat?.dispose()
      this.groundMesh = null
      this.groundMat = null
    }
    if (this.rainLines) {
      this.rainLines.removeFromParent()
      this.rainGeo?.dispose()
      ;(this.rainLines.material as THREE.Material).dispose()
      this.rainLines = null
      this.rainGeo = null
    }
  }
}
