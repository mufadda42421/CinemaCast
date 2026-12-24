"""Pydantic request models with input limits."""
from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, Field, field_validator

WifiFrequency = Literal["2.4 GHz", "5 GHz", "6 GHz", "Mixed / Dual-band"]


class CinemaIn(BaseModel):
    name: str = Field(min_length=1, max_length=100)

    @field_validator("name")
    @classmethod
    def clean_name(cls, value: str) -> str:
        cleaned = " ".join(value.split())
        if not cleaned:
            raise ValueError("Cinema name cannot be empty.")
        return cleaned


class HallIn(BaseModel):
    cinema_id: int | None = None
    name: str = Field(min_length=1, max_length=100)
    width_m: float = Field(gt=0, le=500)
    length_m: float = Field(gt=0, le=500)
    height_m: float = Field(gt=0, le=100)
    capacity: int = Field(ge=0, le=100000)
    wifi_ap_count: int = Field(default=0, ge=0, le=500)
    ap_models: str = Field(default="", max_length=240)
    wifi_frequency: WifiFrequency = "5 GHz"
    network_interface: str = Field(default="", max_length=128)
    max_viewers: int = Field(ge=1, le=500)

    @field_validator("name")
    @classmethod
    def clean_hall_name(cls, value: str) -> str:
        cleaned = " ".join(value.split())
        if not cleaned:
            raise ValueError("Hall name cannot be empty.")
        return cleaned

    @field_validator("ap_models", "network_interface")
    @classmethod
    def strip_text(cls, value: str) -> str:
        return value.strip()


class MovieAddIn(BaseModel):
    path: str = Field(min_length=1, max_length=4096)


class PrepareIn(BaseModel):
    quality: Literal["auto", "360p", "480p", "720p", "1080p"] = "auto"


class ActiveMovieIn(BaseModel):
    movie_id: int | None = None


class QrGenerateIn(BaseModel):
    hall_id: int = Field(gt=0)
    expires_minutes: int | None = Field(default=None, ge=5, le=720)
    max_viewers: int | None = Field(default=None, ge=1, le=500)
    watermark_enabled: bool | None = None


class QrToggleIn(BaseModel):
    enabled: bool


class QrHallIn(BaseModel):
    hall_id: int = Field(gt=0)


class AuthorizeIn(BaseModel):
    token: str = Field(min_length=1, max_length=4096)
    resume_session: str | None = Field(default=None, max_length=256)


class HeartbeatIn(BaseModel):
    session_token: str = Field(min_length=1, max_length=256)
    position: float = Field(default=0, ge=0, le=86400)
    duration: float = Field(default=0, ge=0, le=86400)
    playback_state: str = Field(default="playing", max_length=20)


class LeaveIn(BaseModel):
    session_token: str = Field(min_length=1, max_length=256)


class BindingIn(BaseModel):
    network_interface: str = Field(default="", max_length=128)


class SubnetsIn(BaseModel):
    allowed_subnets: str = Field(default="", max_length=1000)


class CalibrationIn(BaseModel):
    hall_id: int = Field(gt=0)


class TerminateAllIn(BaseModel):
    hall_id: int | None = Field(default=None, gt=0)


class BlockViewersIn(BaseModel):
    blocked: bool


class ViewerLimitIn(BaseModel):
    hall_id: int = Field(gt=0)
    max_viewers: int = Field(ge=1, le=500)


class RevokeAccessIn(BaseModel):
    hall_id: int | None = Field(default=None, gt=0)


class SettingsIn(BaseModel):
    updates: dict[str, Any]


class DatabasePathIn(BaseModel):
    path: str = Field(min_length=1, max_length=1024)


class CheckoutIn(BaseModel):
    plan: Literal["pay_per_viewer", "unlimited_pass"]
    currency: Literal["INR", "USD"]
    viewers: int | None = Field(default=None, ge=1, le=10000)


class RefundIn(BaseModel):
    reason: str = Field(default="", max_length=240)


class AccessCheckoutIn(BaseModel):
    currency: Literal["INR", "USD"]
