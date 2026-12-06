from typing import Generator
from sqlalchemy import create_engine, event
from sqlalchemy.engine import Engine
from sqlalchemy.orm import declarative_base, sessionmaker, Session
from app.config import settings


def normalize_database_url(database_url: str) -> str:
    """
    Normalizes PostgreSQL connection URLs to use the psycopg (v3) driver.
    Leaves SQLite and already-qualified driver URLs unchanged.
    """
    if database_url.startswith("postgres://"):
        return "postgresql+psycopg://" + database_url[len("postgres://"):]
    if database_url.startswith("postgresql://"):
        return "postgresql+psycopg://" + database_url[len("postgresql://"):]
    return database_url


def build_engine(database_url: str) -> Engine:
    """
    Creates a SQLAlchemy engine configured appropriately for either SQLite or PostgreSQL/Supabase.
    """
    normalized_url = normalize_database_url(database_url)

    if normalized_url.startswith("sqlite"):
        # SQLite connection arguments: check_same_thread=False allows FastAPI multi-threaded access
        sqlite_engine = create_engine(
            normalized_url,
            connect_args={"check_same_thread": False},
            echo=False,
        )

        # Configure SQLite PRAGMAs on connect for concurrency and integrity:
        # - WAL (Write-Ahead Logging) enables concurrent readers alongside a writer
        # - busy_timeout prevents immediate "database is locked" operational errors under concurrent load
        # - foreign_keys=ON ensures relational CASCADE delete integrity is enforced
        @event.listens_for(sqlite_engine, "connect")
        def set_sqlite_pragma(dbapi_connection, connection_record):
            cursor = dbapi_connection.cursor()
            cursor.execute("PRAGMA journal_mode=WAL")
            cursor.execute("PRAGMA synchronous=NORMAL")
            cursor.execute("PRAGMA foreign_keys=ON")
            cursor.execute("PRAGMA busy_timeout=5000")
            cursor.close()

        return sqlite_engine

    # PostgreSQL / Supabase pooled engine configuration
    return create_engine(
        normalized_url,
        pool_pre_ping=True,
        pool_recycle=300,
        pool_size=5,
        max_overflow=10,
        echo=False,
    )


engine = build_engine(settings.DATABASE_URL)

SessionLocal = sessionmaker(
    autocommit=False,
    autoflush=False,
    bind=engine,
)

Base = declarative_base()


def init_db() -> None:
    """
    Initializes database schema by creating all registered tables.
    Called on backend startup.
    """
    from app.database import models  # noqa: F401 Ensure models are imported
    Base.metadata.create_all(bind=engine)


def get_db() -> Generator[Session, None, None]:
    """
    FastAPI dependency that provides a transactional database session per request.
    Closes the session when the request finishes.
    Automatically rolls back uncommitted changes on exception to prevent dirty transactions.
    """
    db = SessionLocal()
    try:
        yield db
    except Exception:
        db.rollback()
        raise
    finally:
        db.close()
