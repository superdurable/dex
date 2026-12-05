# Copyright (c) 2026 Super Durable, Inc.
#
# Licensed under the Sustainable Use License 1.0.
# You may not use this file except in compliance with the License.
# See the LICENSE file in the repository root.
#
# SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

"""Starts and stops the OSS latency simulation services for one measure.py run.

The run holds its child process handles, so it never signals a process by PID file. Every service
starts in its own session and stops by process group: TERM, a short wait, then KILL.

Fixed ports:
  s3local (aliyun-oss dialect) 127.0.0.1:19000
  OSS latency proxy  127.0.0.1:9100 and [::1]:9100 (virtual host <bucket>.oss.localhost), control 9101
  server-zd gRPC     127.0.0.1:18801 (metrics 19464), counting gRPC proxy 127.0.0.1:18802 (control 18803)
  Dex Web            127.0.0.1:18811, counting web proxy 127.0.0.1:<port> (control <port>+1)
"""
import contextlib
import fcntl
import json
import os
import shutil
import signal
import socket
import subprocess
import time
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
PORT_LOCK_FILE = os.environ.get("OSS_SIM_PORT_LOCK", "/tmp/dex-oss-sim-ports.lock")
STOP_GRACE_SECONDS = 10
READY_TIMEOUT_SECONDS = 60


class StartupError(RuntimeError):
    """A service exited, or its port did not open, before it became ready."""


class DeferredSignals:
    """Turns SIGINT and SIGTERM into exceptions, except inside critical sections, where it defers them.

    A deferred signal is raised when the outermost critical section ends. This keeps a child that was
    just spawned from leaving the run before its handle is recorded, and keeps cleanup from being cut off.
    """

    def __init__(self):
        self.depth = 0
        self.pending = None

    def install(self):
        signal.signal(signal.SIGINT, self.handle)
        signal.signal(signal.SIGTERM, self.handle)

    def handle(self, signum, frame):
        if self.depth:
            self.pending = signum
            return
        self.raise_for(signum)

    @staticmethod
    def raise_for(signum):
        if signum == signal.SIGINT:
            raise KeyboardInterrupt
        raise SystemExit(128 + signum)

    @contextlib.contextmanager
    def critical(self):
        self.depth += 1
        try:
            yield
        finally:
            self.depth -= 1
            if self.depth == 0 and self.pending is not None:
                signum, self.pending = self.pending, None
                self.raise_for(signum)


def port_listening(port, host="127.0.0.1"):
    family = socket.AF_INET6 if ":" in host else socket.AF_INET
    with socket.socket(family, socket.SOCK_STREAM) as probe:
        probe.settimeout(0.5)
        try:
            return probe.connect_ex((host, port)) == 0
        except OSError:
            return False


def acquire_port_lock():
    """Returns the open lock file; the caller keeps it open for the whole run. Raises when another run holds it."""
    handle = open(PORT_LOCK_FILE, "a")
    try:
        fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        handle.close()
        raise SystemExit("another OSS latency simulation run holds %s and its fixed ports; "
                         "wait for it to finish or stop it" % PORT_LOCK_FILE)
    return handle


class SimulationStack:
    def __init__(self, sim, run_dir, log_dir, signals, build_profile):
        self.sim = sim
        self.run_dir = run_dir
        self.log_dir = log_dir
        self.signals = signals
        self.bin = os.path.join(sim, "bin")
        self.dexcli = os.path.join(self.bin, "dexcli")
        target = os.environ.get("CARGO_TARGET_DIR", os.path.join(sim, "target"))
        # Cargo writes the dev profile to target/debug and every other profile to target/<profile>.
        self.profile_dir = os.path.join(target, "debug" if build_profile == "dev" else build_profile)
        self.processes = {}
        self.web_port = None

    def require_free_ports(self, *endpoints):
        for endpoint in endpoints:
            host, port = endpoint if isinstance(endpoint, tuple) else ("127.0.0.1", endpoint)
            if port_listening(port, host):
                raise StartupError("port %s on %s is already in use by another process; stop it first" % (port, host))

    def start(self, name, command, port, env=None):
        log_path = os.path.join(self.log_dir, name + ".log")
        with self.signals.critical():
            with open(log_path, "ab") as log:
                process = subprocess.Popen(command, stdout=log, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
                                           start_new_session=True, env=env)
            self.processes[name] = process
        deadline = time.time() + READY_TIMEOUT_SECONDS
        while time.time() < deadline:
            # A port opened by another process does not count while this child has exited.
            if process.poll() is not None:
                raise StartupError("%s exited with %s before port %d opened; see %s" % (
                    name, process.returncode, port, log_path))
            if port_listening(port):
                return
            time.sleep(0.2)
        raise StartupError("%s did not open port %d in %d s; see %s" % (name, port, READY_TIMEOUT_SECONDS, log_path))

    def stop(self, *names):
        """Stops the named services, or every service, by process group, and waits for them."""
        with self.signals.critical():
            selected = [name for name in (names or list(self.processes)) if name in self.processes]
            running = [(name, self.processes[name]) for name in selected]
            for _, process in running:
                if process.poll() is None:
                    with contextlib.suppress(ProcessLookupError):
                        os.killpg(process.pid, signal.SIGTERM)
            deadline = time.time() + STOP_GRACE_SECONDS
            for _, process in running:
                with contextlib.suppress(subprocess.TimeoutExpired):
                    process.wait(timeout=max(0.0, deadline - time.time()))
            for _, process in running:
                if process.poll() is None:
                    with contextlib.suppress(ProcessLookupError):
                        os.killpg(process.pid, signal.SIGKILL)
                    process.wait()
            for name in selected:
                del self.processes[name]

    def start_storage(self, delay):
        self.require_free_ports(19000, 9100, ("::1", 9100), 9101)
        shutil.rmtree(os.path.join(self.run_dir, "s3local-data"), ignore_errors=True)
        self.start("s3local", [os.path.join(self.profile_dir, "s3local"),
                               "--data-directory", os.path.join(self.run_dir, "s3local-data"),
                               "--listen-address", "127.0.0.1:19000", "--api-dialect", "aliyun-oss",
                               "--durability", "process-crash-safe"], 19000)
        request = urllib.request.Request("http://127.0.0.1:19000/dexsim", method="PUT")
        with urllib.request.urlopen(request, timeout=10) as response:
            print("  create bucket %d" % response.status)
        self.start("oss-proxy", [os.path.join(self.bin, "simproxy"), "-mode", "oss",
                                 "-listen", "127.0.0.1:9100,[::1]:9100", "-control", "127.0.0.1:9101",
                                 "-target", "http://127.0.0.1:19000", "-delay", delay,
                                 "-request-log", os.path.join(self.log_dir, "oss-requests.jsonl")], 9100)

    def start_server(self, server):
        binary = {"base": os.path.join(self.bin, "server-base", "dex-server-zd"),
                  "main": os.path.join(self.profile_dir, "dex-server-zd")}[server]
        self.require_free_ports(18801, 19464)
        local_dir = os.path.join(self.run_dir, "server-local")
        shutil.rmtree(local_dir, ignore_errors=True)
        config_path = os.path.join(self.run_dir, "server-config.yaml")
        with open(os.path.join(HERE, "server-config.yaml")) as source, open(config_path, "w") as config:
            config.write(source.read().replace("/tmp/dex-oss-sim/run/server-local", local_dir))
        env = dict(os.environ, DEX_ZD_OBJECT_STORE_ACCESS_KEY_ID="s3local",
                   DEX_ZD_OBJECT_STORE_SECRET_ACCESS_KEY="s3local")
        self.start("server-" + server, [binary, "serve", "--config", config_path], 18801, env=env)
        if "grpc-proxy" not in self.processes:
            self.require_free_ports(18802, 18803)
            self.start("grpc-proxy", [os.path.join(self.bin, "simproxy"), "-mode", "grpc",
                                      "-listen", "127.0.0.1:18802", "-control", "127.0.0.1:18803",
                                      "-target", "http://127.0.0.1:18801",
                                      "-request-log", os.path.join(self.log_dir, "grpc-requests.jsonl")], 18802)

    def upload_definitions(self, directory, output_name, attempts=1):
        """Uploads every definition in directory with dexcli; returns its JSON output."""
        output = ""
        for _ in range(attempts):
            result = subprocess.run([self.dexcli, "flow-definition", "upload", directory,
                                     "--server", "127.0.0.1:18801", "--output", "json"],
                                    capture_output=True, text=True)
            output = result.stdout + result.stderr
            if result.returncode == 0:
                break
            time.sleep(1)
        with open(os.path.join(self.log_dir, output_name), "w") as handle:
            handle.write(output)
        return output

    def start_web(self, web, cache_dir):
        self.require_free_ports(18811)
        command = [os.path.join(self.bin, "dex-web-" + web), "--bind-address", "127.0.0.1", "--port", "18811",
                   "--flow-service-address", "127.0.0.1:18802"]
        if web != "base":
            command += ["--flow-definition-cache-dir", cache_dir]
        self.start("web", command, 18811)

    def start_web_proxy(self, port):
        self.require_free_ports(port, port + 1)
        self.web_port = port
        self.start("web-proxy", [os.path.join(self.bin, "simproxy"), "-mode", "web",
                                 "-listen", "127.0.0.1:%d" % port, "-control", "127.0.0.1:%d" % (port + 1),
                                 "-target", "http://127.0.0.1:18811",
                                 "-request-log", os.path.join(self.log_dir, "web-requests.jsonl")], port)

    def control_ports(self):
        return {"storage": 9101, "rpc": 18803, "web": self.web_port + 1}

    def reset(self):
        for port in self.control_ports().values():
            request = urllib.request.Request("http://127.0.0.1:%d/__reset" % port, method="POST")
            urllib.request.urlopen(request, timeout=10).close()

    def stats(self):
        snapshot = {}
        for name, port in self.control_ports().items():
            with urllib.request.urlopen("http://127.0.0.1:%d/__stats" % port, timeout=10) as response:
                snapshot[name] = json.load(response)
        return snapshot
