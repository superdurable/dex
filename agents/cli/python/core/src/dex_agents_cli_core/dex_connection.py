# Copyright (c) 2026 Super Durable, Inc.
#
# Licensed under the Sustainable Use License 1.0.
# You may not use this file except in compliance with the License.
# See the LICENSE file in the repository root.
#
# SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

"""How a command connects to its Dex server: TLS and the credential.

The rules are the ``dex_connection`` cases of
``agents/conformance/cli_config.json``.

.. versionadded:: 0.6.2
"""

from __future__ import annotations

import logging
import posixpath
import re
from collections.abc import Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from dex import (
    AesGcmPayloadCodec,
    ApiKeyCredential,
    ApiKeyExchangeError,
    ClientOptions,
    Credential,
    FileCredential,
    FilePayloadEncryptionKeyProvider,
    FlowServiceTlsOptions,
    PayloadEncryptionError,
    PayloadEncryptionOptions,
    PullWorkerOptions,
    ValueMappingError,
    WorkerOptions,
)

# The SDK exports no code for a value it cannot decode without a codec, only this detail.
from dex._payload_message_codec import MISSING_PAYLOAD_CODEC_MESSAGE

from dex_agents_cli_core.config import (
    CONFIG_SCHEMA,
    EffectiveConfig,
    is_secure_token_url,
    is_valid_url,
)

_TOKEN_URL_PATTERN = re.compile(
    CONFIG_SCHEMA["properties"]["dex"]["properties"]["auth"]["properties"]["token_url"]["pattern"]
)
_PAYLOAD_KEY_FILE_SETTING = "dex.payload_encryption.key_file"
_UNAUTHENTICATED = "UNAUTHENTICATED"
_PERMISSION_DENIED = "PERMISSION_DENIED"
_HTTP_STATUS = re.compile(r"HTTP status ([0-9]{3}|unavailable)")


class DexConnectionSettingsError(Exception):
    """Report a missing or invalid Dex connection setting.

    The command prints the message and exits with code 2. The message names
    the setting to fix and never holds a key or a token.

    Attributes:
        setting: The one setting to fix: a configuration field such as
            ``dex.auth.token_url``, or a variable such as ``DEX_API_KEY``.
        message: The exact English sentence that the conformance file fixes.

    .. versionadded:: 0.6.2
    """

    def __init__(self, setting: str, message: str) -> None:
        """Create the error.

        Args:
            setting: The setting to fix.
            message: The sentence to print.
        """
        super().__init__(message)
        self.setting = setting
        self.message = message


@dataclass(frozen=True)
class DexConnectionSettings:
    """The resolved Dex connection settings of a command, without any secret.

    ``auth`` has the shape of the terminal UI launch document's ``dex.auth``,
    plus the token file's absolute path in ``file`` for ``bearer`` with
    ``source`` ``file``. The secret stays in the environment: ``DEX_API_KEY``
    or ``DEX_CREDENTIAL``.

    Attributes:
        is_tls: Whether ``dex.server`` is an ``https`` URL.
        ca_file: The absolute path of the PEM file of added root CAs, or ``None``.
        server_name: The name the server certificate must match, or ``None``.
        auth: ``{"mode": "none"}``, ``{"mode": "api_key", "token_url": ...,
            "server_id": ...}``, ``{"mode": "bearer", "source": "env"}``, or
            ``{"mode": "bearer", "source": "file", "file": ...}``.
        payload_key_file: The absolute path of the payload key file, or
            ``None`` without payload encryption. Only the path travels to
            other processes, never a key.

            .. versionadded:: 0.6.19

    .. versionadded:: 0.6.2
    """

    is_tls: bool = False
    ca_file: str | None = None
    server_name: str | None = None
    auth: Mapping[str, Any] = field(default_factory=lambda: {"mode": "none"})
    payload_key_file: str | None = None

    @property
    def mode(self) -> str:
        """Return ``none``, ``api_key``, or ``bearer``."""
        return str(self.auth["mode"])

    @property
    def is_payload_encrypted(self) -> bool:
        """Return whether every Client and Worker encrypts payloads with ``payload_key_file``.

        .. versionadded:: 0.6.19
        """
        return self.payload_key_file is not None

    def to_json(self) -> dict[str, Any]:
        """Return the settings in the conformance file's ``settings`` shape.

        Returns:
            ``{"tls": {"enabled", "ca_file", "server_name"}, "auth": {...}}``,
            plus ``"payload_encryption": {"key_file": ...}`` with a payload
            key file.

        .. versionchanged:: 0.6.19
           Adds ``payload_encryption`` with a payload key file.
        """
        settings: dict[str, Any] = {
            "tls": self.launch_tls(),
            "auth": dict(self.auth),
        }
        if self.payload_key_file is not None:
            settings["payload_encryption"] = {"key_file": self.payload_key_file}
        return settings

    @classmethod
    def from_json(cls, value: Mapping[str, Any]) -> DexConnectionSettings:
        """Read the settings that ``to_json`` returned.

        Args:
            value: The JSON object.

        Returns:
            The settings.

        .. versionchanged:: 0.6.19
           Reads ``payload_encryption``. JSON without it, such as an earlier
           release wrote, has no payload key file.
        """
        tls = value["tls"]
        payload_encryption = value.get("payload_encryption")
        return cls(
            is_tls=bool(tls["enabled"]),
            ca_file=tls["ca_file"],
            server_name=tls["server_name"],
            auth=dict(value["auth"]),
            payload_key_file=None
            if payload_encryption is None
            else str(payload_encryption["key_file"]),
        )

    def launch_tls(self) -> dict[str, Any]:
        """Return the terminal UI launch document's ``dex.tls``."""
        return {"enabled": self.is_tls, "ca_file": self.ca_file, "server_name": self.server_name}

    def launch_auth(self) -> dict[str, Any]:
        """Return the terminal UI launch document's ``dex.auth``: ``auth`` without ``file``."""
        return {name: value for name, value in self.auth.items() if name != "file"}

    def launch_payload_codec(self) -> dict[str, str] | None:
        """Return the terminal UI launch document's ``dex.payload_codec``.

        It names the key file's absolute path and never holds a key. Without
        encryption it returns ``None``.
        """
        if self.payload_key_file is None:
            return None
        return {"key_file": self.payload_key_file}

    def terminal_ui_auth_variables(self, variables: Mapping[str, str]) -> dict[str, str]:
        """Return the one auth variable the terminal UI needs, with its value.

        Args:
            variables: The command's trimmed Dex connection variables.

        Returns:
            ``DEX_API_KEY`` or ``DEX_CREDENTIAL`` with the trimmed secret,
            ``DEX_CREDENTIAL_FILE`` with the resolved path, or nothing.
        """
        if self.mode == "api_key":
            return {"DEX_API_KEY": variables["DEX_API_KEY"]}
        if self.mode == "bearer" and self.auth["source"] == "env":
            return {"DEX_CREDENTIAL": variables["DEX_CREDENTIAL"]}
        if self.mode == "bearer":
            return {"DEX_CREDENTIAL_FILE": str(self.auth["file"])}
        return {}


def resolve_dex_connection_settings(
    config: EffectiveConfig,
    variables: Mapping[str, str],
    *,
    config_directory: Path,
    home: Path,
    working_directory: Path,
) -> DexConnectionSettings:
    """Return how a command connects to its Dex server, from the file and the environment.

    Only ``dex.auth.mode`` turns authentication on; the variables never do. A
    variable overrides the matching field of the selected mode:
    ``DEX_TOKEN_URL``, ``DEX_SERVER_ID``, and ``DEX_CREDENTIAL_FILE``.
    ``DEX_TLS_CA_FILE`` and ``DEX_TLS_SERVER_NAME`` override ``dex.tls``, and
    are read only for an ``https`` ``dex.server``. ``DEX_CODEC_KEY_FILE``
    overrides ``dex.payload_encryption.key_file`` for any ``dex.server``, and
    turns payload encryption on without that section. A path from the file
    expands a leading ``~`` and is relative to the file's directory; a path
    from a variable is relative to the working directory. Paths are
    normalized lexically, without reading the file system. The secret
    variables are checked to be set, and never copied into the result.

    Example:
        >>> settings = resolve_dex_connection_settings(
        ...     loaded.config,
        ...     environment.dex_connection_variables,
        ...     config_directory=loaded.directory,
        ...     home=environment.home,
        ...     working_directory=Path.cwd(),
        ... )
        >>> settings.to_json()["auth"]["mode"]
        'api_key'

    Args:
        config: The effective configuration, which passed ``resolve_config``.
        variables: The trimmed, non-empty Dex connection variables, such as
            ``CommandEnvironment.dex_connection_variables``.
        config_directory: The directory of the configuration file.
        home: The home directory, which a leading ``~`` means.
        working_directory: The directory a relative variable path is relative to.

    Returns:
        The settings.

    Raises:
        DexConnectionSettingsError: The first missing or invalid setting: for
            ``api_key`` the token URL, the server ID, then ``DEX_API_KEY``;
            for ``bearer`` the token or the token file.

    .. versionadded:: 0.6.2

    .. versionchanged:: 0.6.19
       Resolves the payload key file.
    """
    trimmed = {name: value.strip() for name, value in variables.items() if value.strip()}
    dex = config.dex
    is_tls = dex.server.startswith("https://")

    def from_file(path: str | None) -> str | None:
        return None if path is None else _expand_path(path, str(config_directory), str(home))

    def from_variable(name: str) -> str | None:
        value = trimmed.get(name)
        if value is None:
            return None
        return _expand_path(value, str(working_directory), str(home))

    ca_file: str | None = None
    server_name: str | None = None
    if is_tls:
        ca_file = from_variable("DEX_TLS_CA_FILE") or from_file(dex.tls.ca_file)
        server_name = trimmed.get("DEX_TLS_SERVER_NAME") or dex.tls.server_name
    auth = dex.auth
    resolved_auth: dict[str, Any]
    if auth.mode == "api_key":
        resolved_auth = _resolve_api_key(trimmed, auth.token_url, auth.server_id)
    elif auth.mode == "bearer" and auth.source == "env":
        if "DEX_CREDENTIAL" not in trimmed:
            raise DexConnectionSettingsError(
                "DEX_CREDENTIAL",
                "DEX_CREDENTIAL is not set; dex.auth mode bearer with source env needs it.",
            )
        resolved_auth = {"mode": "bearer", "source": "env"}
    elif auth.mode == "bearer":
        token_file = from_variable("DEX_CREDENTIAL_FILE") or from_file(auth.file)
        if token_file is None:
            raise DexConnectionSettingsError(
                "dex.auth.file",
                "dex.auth mode bearer with source file needs a token file; set dex.auth.file "
                "or DEX_CREDENTIAL_FILE.",
            )
        resolved_auth = {"mode": "bearer", "source": "file", "file": token_file}
    else:
        resolved_auth = {"mode": "none"}
    payload_encryption = dex.payload_encryption
    payload_key_file = from_variable("DEX_CODEC_KEY_FILE") or from_file(
        None if payload_encryption is None else payload_encryption.key_file
    )
    return DexConnectionSettings(is_tls, ca_file, server_name, resolved_auth, payload_key_file)


def _resolve_api_key(
    variables: Mapping[str, str], file_token_url: str | None, file_server_id: str | None
) -> dict[str, Any]:
    token_url = variables.get("DEX_TOKEN_URL")
    if token_url is not None:
        if _TOKEN_URL_PATTERN.match(token_url) is None or not is_valid_url(token_url):
            raise DexConnectionSettingsError(
                "DEX_TOKEN_URL",
                "DEX_TOKEN_URL must be an http or https URL without user info or a fragment.",
            )
        if not is_secure_token_url(token_url):
            raise DexConnectionSettingsError(
                "DEX_TOKEN_URL",
                "DEX_TOKEN_URL must use https; http is allowed only on localhost, 127.0.0.0/8, "
                "and [::1].",
            )
    token_url = token_url or file_token_url
    if token_url is None:
        raise DexConnectionSettingsError(
            "dex.auth.token_url",
            "dex.auth mode api_key needs a token URL; set dex.auth.token_url or DEX_TOKEN_URL.",
        )
    server_id = variables.get("DEX_SERVER_ID") or file_server_id
    if server_id is None:
        raise DexConnectionSettingsError(
            "dex.auth.server_id",
            "dex.auth mode api_key needs a server ID; set dex.auth.server_id or DEX_SERVER_ID.",
        )
    if "DEX_API_KEY" not in variables:
        raise DexConnectionSettingsError(
            "DEX_API_KEY", "DEX_API_KEY is not set; dex.auth mode api_key needs it."
        )
    return {"mode": "api_key", "token_url": token_url, "server_id": server_id}


def _expand_path(path: str, base_directory: str, home: str) -> str:
    if path == "~" or path.startswith("~/"):
        path = home + path[1:]
    return posixpath.normpath(posixpath.join(base_directory, path))


class _EnvironmentBearerCredential:
    """A bearer token from ``DEX_CREDENTIAL``; formatting it never shows the token."""

    def __init__(self, token: str) -> None:
        self._token = token

    def token(self) -> str:
        return self._token

    def __repr__(self) -> str:
        return "_EnvironmentBearerCredential(DEX_CREDENTIAL)"


class DexConnection:
    """The TLS options and the credential that every Client and Worker of a command shares.

    Open it once per process after ``resolve_dex_connection_settings``,
    build the Client and Worker options from it, and close it after every
    Client and Worker closed.

    Example:
        >>> connection = DexConnection.open(settings, environment.dex_connection_variables)
        >>> client = AsyncClient(registry, cache, connection.client_options(address))
        >>> ...
        >>> await client.close()
        >>> connection.close()

    Attributes:
        settings: The resolved settings.

    .. versionadded:: 0.6.2
    """

    def __init__(
        self,
        settings: DexConnectionSettings,
        tls: FlowServiceTlsOptions | None,
        credential: Credential | None,
        payload_encryption: PayloadEncryptionOptions | None = None,
    ) -> None:
        """Hold opened options; ``open`` builds them.

        Args:
            settings: The resolved settings.
            tls: The TLS options, or ``None`` for plaintext.
            credential: The credential, or ``None`` for none.
            payload_encryption: The payload codec, or ``None`` without one.

                .. versionadded:: 0.6.19
        """
        self.settings = settings
        self._tls = tls
        self._credential = credential
        self._payload_encryption = payload_encryption

    @classmethod
    def open(
        cls,
        settings: DexConnectionSettings,
        variables: Mapping[str, str],
        payload_encryption: PayloadEncryptionOptions | None = None,
    ) -> DexConnection:
        """Read the CA file, the token file, and the payload key file, and create the credential.

        Args:
            settings: The resolved settings.
            variables: The trimmed Dex connection variables, which hold the
                secret that ``settings`` names.
            payload_encryption: The codec that ``open_payload_encryption``
                already returned for ``settings``, so one process reads the
                key file once. ``None``, the default, reads the key file
                that ``settings`` names, if any.

                .. versionadded:: 0.6.19

        Returns:
            The connection.

        Raises:
            DexConnectionSettingsError: A file cannot be read or is empty, the
                payload key file is not a valid key file, or the secret is
                not set.

        .. versionchanged:: 0.6.19
           Reads the payload key file.
        """
        tls: FlowServiceTlsOptions | None = None
        if settings.is_tls:
            tls = FlowServiceTlsOptions(
                additional_root_cas_pem=_read_ca_file(settings.ca_file),
                server_name=settings.server_name,
            )
        if payload_encryption is None:
            payload_encryption = open_payload_encryption(settings)
        return cls(settings, tls, _open_credential(settings, variables), payload_encryption)

    def client_options(self, server_address: str) -> ClientOptions:
        """Return the options of a Client of this server.

        Args:
            server_address: The ``host:port`` of the Dex server.

        Returns:
            The options with the TLS settings, the credential, and the
            payload codec.

        .. versionchanged:: 0.6.19
           Adds the payload codec.
        """
        return ClientOptions(
            server_address=server_address,
            flow_service_tls=self._tls,
            credential=self._credential,
            payload_encryption=self._payload_encryption,
        )

    def worker_options(self, server_address: str, pull: PullWorkerOptions) -> WorkerOptions:
        """Return the options of a pull Worker of this server.

        Args:
            server_address: The ``host:port`` of the Dex server.
            pull: The pull options.

        Returns:
            The options with the TLS settings, the credential, and the
            payload codec.

        .. versionchanged:: 0.6.19
           Adds the payload codec.
        """
        return WorkerOptions(
            server_address=server_address,
            flow_service_tls=self._tls,
            credential=self._credential,
            pull=pull,
            payload_encryption=self._payload_encryption,
        )

    def describe_setup_error(self, error: ValueError) -> str:
        """Return the startup line for a Client or Worker that rejected the TLS settings.

        Args:
            error: The ``ValueError`` the Client or Worker constructor raised.

        Returns:
            One line that names the setting.
        """
        if self.settings.server_name is not None and "server_name" in str(error):
            return (
                "dex.tls.server_name or DEX_TLS_SERVER_NAME is not a valid TLS server name: "
                f"{error}"
            )
        return f"the TLS settings of dex.tls cannot be used: {error}"

    def close(self) -> None:
        """Close the credential; call it after every Client and Worker closed."""
        if isinstance(self._credential, ApiKeyCredential):
            self._credential.close()


def _read_ca_file(path: str | None) -> bytes | None:
    if path is None:
        return None
    try:
        return Path(path).read_bytes()
    except OSError as error:
        raise DexConnectionSettingsError(
            "dex.tls.ca_file",
            f"cannot read the CA file {path} that dex.tls.ca_file or DEX_TLS_CA_FILE names: "
            f"{error.strerror or error}",
        ) from error


def open_payload_encryption(settings: DexConnectionSettings) -> PayloadEncryptionOptions | None:
    """Read and check the payload key file, and return the payload codec of every Client and Worker.

    A command calls it once before it starts or reuses a Dex server, so a bad
    key file fails first; ``DexConnection.open`` calls it again.

    Args:
        settings: The resolved settings.

    Returns:
        The AES-GCM codec of the key file, or ``None`` without
        ``payload_key_file``.

    Raises:
        DexConnectionSettingsError: The key file cannot be read or is not a
            valid payload key file. The message never holds key bytes.

    .. versionadded:: 0.6.19
    """
    path = settings.payload_key_file
    if path is None:
        return None
    try:
        key_provider = FilePayloadEncryptionKeyProvider(path)
    except OSError as error:
        raise DexConnectionSettingsError(
            "dex.payload_encryption.key_file",
            f"cannot read the payload key file {path} that dex.payload_encryption.key_file or "
            f"DEX_CODEC_KEY_FILE names: {error.strerror or error}",
        ) from error
    except ValueError as error:
        raise DexConnectionSettingsError(
            "dex.payload_encryption.key_file",
            f"the payload key file {path} that dex.payload_encryption.key_file or "
            f"DEX_CODEC_KEY_FILE names is not a valid key file: {error}",
        ) from error
    return PayloadEncryptionOptions(AesGcmPayloadCodec(key_provider))


def describe_payload_encryption_failure(
    failure: BaseException, settings: DexConnectionSettings, *, is_key_file_named: bool = True
) -> str | None:
    """Return the one-line error for a value that the payload key file cannot decrypt or encrypt.

    Args:
        failure: The failure, whose cause chain is searched for the SDK's
            ``PayloadEncryptionError``.
        settings: The command's connection settings.
        is_key_file_named: Whether the line names the key file's path.
            The Worker host passes ``False`` for every line it sends the
            launcher, which then shows the line without the path.

    Without a payload key file, it recognizes the SDK's refusal to decode an
    encrypted value without a codec: a ``ValueMappingError`` whose
    ``operation`` is ``decode`` and whose ``detail`` is the SDK's
    missing-codec text. The SDK gives that case no other field.

    Returns:
        The line: with a key file, it names the category, the key ID, and
        the settings to check; without one, it says to restore them.
        ``None`` when no such error caused the failure.

    .. versionadded:: 0.6.19
    """
    if settings.payload_key_file is None:
        for error in _cause_chain(failure):
            if (
                isinstance(error, ValueMappingError)
                and not isinstance(error, PayloadEncryptionError)
                and error.operation == "decode"
                and error.detail == MISSING_PAYLOAD_CODEC_MESSAGE
            ):
                return (
                    "the session holds encrypted values, but payload encryption is off. Set "
                    "dex.payload_encryption.key_file or DEX_CODEC_KEY_FILE to the key file "
                    "that encrypted the session."
                )
        return None
    for error in _cause_chain(failure):
        if not isinstance(error, PayloadEncryptionError):
            continue
        key_id = f", key ID {error.key_id}" if error.key_id else ""
        key_file = f" {settings.payload_key_file}" if is_key_file_named else ""
        return (
            f"the payload key file{key_file} cannot decrypt or encrypt a "
            f"session value ({error.category.value}{key_id}). Use the key file that encrypted "
            "the session; dex.payload_encryption.key_file or DEX_CODEC_KEY_FILE names it."
        )
    return None


def describe_payload_key_file_failure_without_path(
    failure: BaseException, settings: DexConnectionSettings
) -> str | None:
    """Return the Worker host's line for a payload key file failure, without the file's path.

    The Worker host settings name the key file; the lines the Worker host
    sends the launcher, which the terminal shows, do not.

    Args:
        failure: The failure, whose cause chain is searched.
        settings: The Worker host's connection settings.

    Returns:
        A fixed line for a key file that cannot be read or is not valid; the
        ``describe_payload_encryption_failure`` line without the path for a
        value it cannot decrypt or encrypt; ``None`` otherwise.

    .. versionadded:: 0.6.19
    """
    for error in _cause_chain(failure):
        if (
            isinstance(error, DexConnectionSettingsError)
            and error.setting == _PAYLOAD_KEY_FILE_SETTING
        ):
            return (
                "the payload key file that dex.payload_encryption.key_file or DEX_CODEC_KEY_FILE "
                "names cannot be read or is not a valid key file."
            )
    return describe_payload_encryption_failure(failure, settings, is_key_file_named=False)


def _open_credential(
    settings: DexConnectionSettings, variables: Mapping[str, str]
) -> Credential | None:
    auth = settings.auth
    if settings.mode == "api_key":
        api_key = variables.get("DEX_API_KEY", "").strip()
        if not api_key:
            raise DexConnectionSettingsError(
                "DEX_API_KEY", "DEX_API_KEY is not set; dex.auth mode api_key needs it."
            )
        return ApiKeyCredential(str(auth["token_url"]), str(auth["server_id"]), api_key)
    if settings.mode == "bearer" and auth["source"] == "env":
        token = variables.get("DEX_CREDENTIAL", "").strip()
        if not token:
            raise DexConnectionSettingsError(
                "DEX_CREDENTIAL",
                "DEX_CREDENTIAL is not set; dex.auth mode bearer with source env needs it.",
            )
        return _EnvironmentBearerCredential(token)
    if settings.mode == "bearer":
        path = str(auth["file"])
        try:
            return FileCredential(path)
        except ValueError as error:
            raise DexConnectionSettingsError(
                "dex.auth.file",
                f"the bearer token file {path} that dex.auth.file or DEX_CREDENTIAL_FILE names "
                "is empty",
            ) from error
        except (OSError, UnicodeError) as error:
            reason = error.strerror if isinstance(error, OSError) and error.strerror else error
            raise DexConnectionSettingsError(
                "dex.auth.file",
                f"cannot read the bearer token file {path} that dex.auth.file or "
                f"DEX_CREDENTIAL_FILE names: {reason}",
            ) from error
    return None


def describe_rejected_dex_credential(
    failure: BaseException, settings: DexConnectionSettings, server_address: str
) -> str | None:
    """Return the one-line error for a credential that the token endpoint or Dex rejected.

    It looks through the cause chain for the SDK's ``ApiKeyExchangeError``,
    then for a gRPC ``UNAUTHENTICATED`` or ``PERMISSION_DENIED``. Check it
    before an ``UNAVAILABLE``, which a failed token lookup can also cause.
    The line names only the HTTP status or the gRPC status code: a remote
    error text is untrusted and may echo the credential.

    Args:
        failure: The failure of a Worker start or a Client call.
        settings: The command's connection settings.
        server_address: The ``host:port`` of the Dex server.

    Returns:
        The line, which names the setting to check and never holds a secret;
        ``None`` when no rejected credential caused the failure.

    .. versionadded:: 0.6.2
    """
    chain = _cause_chain(failure)
    for error in chain:
        if isinstance(error, ApiKeyExchangeError):
            http_status = _HTTP_STATUS.search(str(error))
            return (
                "could not exchange DEX_API_KEY for an access token at "
                f"{settings.auth.get('token_url')} (HTTP status "
                f"{http_status.group(1) if http_status else 'unavailable'}). Check "
                "DEX_API_KEY, dex.auth.token_url, and dex.auth.server_id."
            )
    for error in chain:
        status = _grpc_status(error)
        if status is None:
            continue
        what, hint = _rejected_credential_wording(settings)
        if status == _UNAUTHENTICATED:
            return f"the Dex server at {server_address} rejected {what} (UNAUTHENTICATED). {hint}"
        return (
            f"the Dex server at {server_address} denied {what} (PERMISSION_DENIED). Use a "
            "credential that may run Workers and start Flows."
        )
    return None


def describe_dex_refusal_without_details(failure: BaseException) -> str | None:
    """Return a line for a failure that a Dex refusal caused, without the server's details.

    Use it wherever a Dex call's failure is logged or printed without the
    command's connection settings at hand. The details of an
    ``UNAUTHENTICATED`` or ``PERMISSION_DENIED`` answer are untrusted and may
    echo the credential, so the line names only the status code.

    Args:
        failure: The failure, whose cause chain is searched.

    Returns:
        The line, or ``None`` when no such refusal is in the cause chain.

    .. versionadded:: 0.6.2
    """
    for error in _cause_chain(failure):
        status = _grpc_status(error)
        if status is not None:
            return f"the Dex server refused the call ({status}); check dex.auth and its credential"
    return None


class DexRefusalDetailsFilter(logging.Filter):
    """Rewrite log records that carry a Dex refusal, so its server details never reach the log.

    A record whose arguments or exception hold an ``UNAUTHENTICATED`` or
    ``PERMISSION_DENIED`` error, such as the SDK's Worker reporting a failed
    Flow definition upload, gets the status code and a local hint instead.
    A record that already formatted the error into its message text is not
    recognized.

    .. versionadded:: 0.6.2
    """

    def filter(self, record: logging.LogRecord) -> bool:
        """Rewrite the record when it carries a Dex refusal; always keep it.

        Args:
            record: The record.

        Returns:
            ``True``.
        """
        if isinstance(record.args, tuple):
            record.args = tuple(_without_refusal_details(value) for value in record.args)
        failure = record.exc_info[1] if record.exc_info else None
        refused = None if failure is None else describe_dex_refusal_without_details(failure)
        if refused is not None:
            record.msg = f"{record.getMessage()}: {refused}"
            record.args = None
            record.exc_info = None
            record.exc_text = None
        return True


def _without_refusal_details(value: object) -> object:
    if not isinstance(value, BaseException):
        return value
    refused = describe_dex_refusal_without_details(value)
    return value if refused is None else refused


def _rejected_credential_wording(settings: DexConnectionSettings) -> tuple[str, str]:
    if settings.mode == "api_key":
        return "the access token for DEX_API_KEY", "Check DEX_API_KEY and dex.auth.server_id."
    if settings.mode == "bearer" and settings.auth["source"] == "env":
        return "the bearer token in DEX_CREDENTIAL", "Check DEX_CREDENTIAL."
    if settings.mode == "bearer":
        return (
            f"the bearer token in {settings.auth['file']}",
            "Check that file, or DEX_CREDENTIAL_FILE.",
        )
    return "the request without a credential", "Set dex.auth in the configuration file."


def _cause_chain(failure: BaseException) -> list[BaseException]:
    chain: list[BaseException] = []
    seen: set[int] = set()
    current: BaseException | None = failure
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        chain.append(current)
        current = current.__cause__ or current.__context__
    return chain


def _grpc_status(error: BaseException) -> str | None:
    """Return a gRPC error's or a Dex service error's status name, by shape, if it is a refusal."""
    code = getattr(error, "code", None)
    if callable(code):
        code = code()
    name = getattr(code, "name", None)
    if name not in (_UNAUTHENTICATED, _PERMISSION_DENIED):
        return None
    return str(name)
