// Fixed X4 Pro surface. XTOS redraws the scene on invalidation, so there
// is no DOM subscription work to perform in the Store base.
export class Store {}
export class Component {}
export class ReactiveComponent {}
// #if window
export const window = { innerWidth: 480, innerHeight: 800 }
// #end
export let root = -1
export function mount(component: number) {
  root = component
}
// #if frame
type Frame = (time: number) => void
let pending: Frame[] = []
export function requestAnimationFrame(callback: Frame) {
  return pending.push(callback)
}
export function frame(time: number) {
  // #if audioContext
  audioContext.currentTime = time / 1000
  // #end
  const current = pending
  pending = []
  for (const callback of current) callback(time)
  return pending.length
}
// #end

// #if audioContext
// This reader has no audio output. Advance the audio clock with the frame
// clock so apps scheduling silent oscillators still make progress.
export const audioContext = {
  currentTime: 0,
  destination: 0,
  createOscillator() {
    return {
      type: 'sine',
      frequency: { value: 440 },
      connect(destination: number) {},
      start(time: number) {},
      stop(time: number) {}
    }
  }
}
// #end
