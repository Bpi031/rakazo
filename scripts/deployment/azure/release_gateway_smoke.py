"""Exercise the packaged gateway on loopback with no credentials or upstream."""

import http.client
import importlib.util
from pathlib import Path
from threading import Thread


spec = importlib.util.spec_from_file_location("gateway", Path(__file__).with_name("inference_gateway.py"))
gateway = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gateway)
with gateway.BoundedServer(("127.0.0.1", 0), gateway.handler({}, "test-only-" * 4, None)) as server:
    worker = Thread(target=server.serve_forever, daemon=True)
    worker.start()
    try:
        for method, path, payload, expected in (("GET", "/health", None, 200), ("POST", "/v1/responses", "{}", 403)):
            connection = http.client.HTTPConnection("127.0.0.1", server.server_address[1], timeout=5)
            try:
                connection.request(method, path, body=payload)
                response = connection.getresponse()
                if response.status != expected or not response.read():
                    raise ValueError("gateway image smoke did not return the expected health or denial response")
            finally:
                connection.close()
    finally:
        server.shutdown()
        worker.join(timeout=5)
