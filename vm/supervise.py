"""Restart only the OuikFinder reader started by this supervisor."""
import os
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
READER = HERE / "ouikalendar_service.py"
MAIN_PULSE = HERE / "service.heartbeat"
FB_PULSE = HERE / "facebook.heartbeat"
FB_PAUSE = HERE / "facebook.pause"
MAIN_TIMEOUT = 20 * 60
FB_TIMEOUT = 3 * 3600
CHECK_EVERY = 15


def pulse_time(path):
    try:
        return path.stat().st_mtime
    except FileNotFoundError:
        return 0.0


def recovery_reason(started_at, now):
    if now - max(started_at, pulse_time(MAIN_PULSE)) >= MAIN_TIMEOUT:
        return "lecteur bloqué (aucun progrès depuis 20 min)"
    facebook_at = pulse_time(FB_PULSE)
    if facebook_at >= started_at and not FB_PAUSE.exists() and now - facebook_at >= FB_TIMEOUT:
        return "collecte Facebook bloquée (aucun progrès depuis 3 h)"
    return None


def log(message):
    print(time.strftime("%H:%M:%S"), "supervision :", message, flush=True)


def stop_reader(process):
    if process.poll() is not None:
        return
    if os.name == "nt":
        command = Path(os.environ["SystemRoot"]) / "System32" / "taskkill.exe"
        try:
            subprocess.run([str(command), "/PID", str(process.pid), "/T", "/F"], check=False, timeout=20,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        except (OSError, subprocess.TimeoutExpired):
            pass
        if process.poll() is None:
            process.kill()
    else:
        process.terminate()
    process.wait(timeout=20)


def monitor(process, started_at):
    while process.poll() is None:
        reason = recovery_reason(started_at, time.time())
        if reason:
            log(reason)
            stop_reader(process)
            return
        time.sleep(CHECK_EVERY)
    log(f"lecteur arrêté (code {process.returncode})")


def main():
    delay = 30
    while True:
        started_at = time.time()
        process = subprocess.Popen([sys.executable, str(READER)], cwd=HERE)
        try:
            monitor(process, started_at)
        finally:
            stop_reader(process)
        if time.time() - started_at >= MAIN_TIMEOUT:
            delay = 30
        log(f"redémarrage dans {delay} s")
        time.sleep(delay)
        delay = min(300, delay * 2)


if __name__ == "__main__":
    main()
