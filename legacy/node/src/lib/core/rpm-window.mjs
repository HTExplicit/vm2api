export const RPM_WINDOW_MS = 60_000

export class MinuteWindow {
  times = []
  start = 0

  get length() {
    return this.times.length - this.start
  }

  at(index) {
    return this.times[this.start + index]
  }

  expire(now) {
    const times = this.times
    while (this.start < times.length && now - times[this.start] >= RPM_WINDOW_MS) this.start++
    if (this.start > 0 && this.start * 2 >= times.length) {
      this.times = times.slice(this.start)
      this.start = 0
    }
  }

  expireEach(now, visit) {
    // expire() can compact the array. Enumerate the removed prefix of the old one.
    const { times, start, length } = this
    this.expire(now)
    const removed = length - this.length
    for (let i = 0; i < removed; i++) visit(times[start + i])
  }

  add(time) {
    const times = this.times
    if (times.length === 0 || time >= times[times.length - 1]) {
      times.push(time)
      return
    }
    // Concurrent admissions may finish in a different order than they started.
    // Keep expiry and the advertised retry time in timestamp order.
    let lo = this.start
    let hi = times.length
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2)
      if (times[mid] <= time) lo = mid + 1
      else hi = mid
    }
    times.splice(lo, 0, time)
  }
}

/** Per-identity sliding minutes for local accounting. Zero-traffic reads allocate no buckets. */
export class RpmBuckets extends Map {
  #nextSweep = -Infinity

  read(id, now) {
    const window = this.get(id)
    if (!window) return
    window.expire(now)
    if (window.length) return window
    this.delete(id)
  }

  record(id, now) {
    if (this.size >= 1024 && now >= this.#nextSweep) {
      this.#nextSweep = now + RPM_WINDOW_MS
      for (const [key, window] of this) {
        if (now - window.at(window.length - 1) >= RPM_WINDOW_MS) this.delete(key)
      }
    }
    let window = this.read(id, now)
    if (!window) {
      window = new MinuteWindow()
      this.set(id, window)
    }
    window.add(now)
    return window.length
  }
}
