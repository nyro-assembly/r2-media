"""Reference signer for the cross-check in sigv4.test.js.

Reads a JSON list of requests on stdin, signs each with botocore's
S3SigV4Auth at the given timestamp, prints the signatures as JSON.
No network, no real credentials: the test passes example keys.
"""
import json
import sys

from botocore.auth import S3SigV4Auth
from botocore.awsrequest import AWSRequest
from botocore.credentials import Credentials

out = []
for r in json.load(sys.stdin):
    req = AWSRequest(method=r["method"], url=r["url"], headers=r["headers"])
    req.context["timestamp"] = r["timestamp"]
    auth = S3SigV4Auth(Credentials(r["accessKeyId"], r["secretAccessKey"]), "s3", r["region"])
    canonical = auth.canonical_request(req)
    string_to_sign = auth.string_to_sign(req, canonical)
    out.append({"signature": auth.signature(string_to_sign, req), "canonical": canonical})
print(json.dumps(out))
