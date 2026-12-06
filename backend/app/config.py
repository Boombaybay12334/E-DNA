from typing import List, Optional, Union
from pydantic import field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    """Central application configuration loaded from environment variables."""

    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )

    APP_NAME: str = "edna-explorer-api"
    APP_VERSION: str = "1.0.0"
    APP_ENV: str = "development"
    DEBUG: bool = True

    HOST: str = "127.0.0.1"
    PORT: int = 8000
    API_PREFIX: str = "/api"

    # CORS origins permitted for browser communication
    CORS_ORIGINS: Union[List[str], str] = [
        "http://localhost:5173",
        "http://127.0.0.1:5173",
    ]

    # Database Configuration (PostgreSQL/Supabase or SQLite)
    DATABASE_URL: str = "sqlite:///./edna_explorer.db"

    # Optional Supabase Project Credentials
    SUPABASE_URL: Optional[str] = None
    SUPABASE_SERVICE_ROLE_KEY: Optional[str] = None

    # External ML Microservice Configuration
    ML_SERVICE_URL: Optional[str] = None
    ML_SERVICE_TIMEOUT_SECONDS: float = 300.0

    # File constraints & Validation thresholds
    MAX_FILE_SIZE_BYTES: int = 10 * 1024 * 1024  # 10 MB limit
    MAX_ABUNDANCE_FILE_SIZE_BYTES: int = 15 * 1024 * 1024  # 15 MB limit
    MAX_METADATA_FILE_SIZE_BYTES: int = 5 * 1024 * 1024  # 5 MB limit
    MIN_SEQUENCE_LENGTH: int = 200  # 18S V4 minimal expected amplicon length
    MAX_SEQUENCE_LENGTH: int = 2000
    ALLOWED_EXTENSIONS: List[str] = [".fasta", ".fa", ".fna"]

    @field_validator("CORS_ORIGINS", mode="before")
    @classmethod
    def parse_cors_origins(cls, value: Union[List[str], str]) -> List[str]:
        if isinstance(value, str):
            return [origin.strip() for origin in value.split(",") if origin.strip()]
        return value

    @field_validator("ML_SERVICE_URL", mode="before")
    @classmethod
    def normalize_ml_service_url(cls, value: Optional[str]) -> Optional[str]:
        if isinstance(value, str):
            stripped = value.strip().rstrip("/")
            return stripped or None
        return value


settings = Settings()
