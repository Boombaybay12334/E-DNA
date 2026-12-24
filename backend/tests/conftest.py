import os
import tempfile

# Force isolated local SQLite settings for self-contained tests BEFORE importing app modules,
# so developer/production backend/.env values (e.g. Supabase or live ngrok ML URL) never affect pytest.
_test_pragma_db_fd, _test_pragma_db_path = tempfile.mkstemp(prefix="edna_pytest_", suffix=".db")
os.close(_test_pragma_db_fd)
os.environ["DATABASE_URL"] = f"sqlite:///{_test_pragma_db_path}"
os.environ["ML_SERVICE_URL"] = ""

import pytest  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402
from sqlalchemy import create_engine  # noqa: E402
from sqlalchemy.orm import sessionmaker  # noqa: E402
from sqlalchemy.pool import StaticPool  # noqa: E402
from app.database.connection import Base, get_db  # noqa: E402
from app.main import app  # noqa: E402

# Create an isolated, in-memory SQLite database dedicated exclusively to tests
TEST_DB_URL = "sqlite:///:memory:"
test_engine = create_engine(
    TEST_DB_URL,
    connect_args={"check_same_thread": False},
    poolclass=StaticPool,
)
TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=test_engine)


@pytest.fixture(scope="session", autouse=True)
def setup_test_database():
    """Initializes tables in the isolated test database before any tests run."""
    Base.metadata.create_all(bind=test_engine)
    yield
    Base.metadata.drop_all(bind=test_engine)
    # Clean up temporary SQLite pragma test DB files
    for suffix in ("", "-wal", "-shm"):
        candidate = f"{_test_pragma_db_path}{suffix}"
        if os.path.exists(candidate):
            try:
                os.remove(candidate)
            except OSError:
                pass


@pytest.fixture
def db_session():
    """Provides a transactional database session rolled back after each test."""
    session = TestingSessionLocal()
    try:
        yield session
    finally:
        session.close()


@pytest.fixture
def client(db_session):
    """Provides a TestClient overriding get_db with the isolated test session."""
    def override_get_db():
        try:
            yield db_session
        finally:
            pass

    app.dependency_overrides[get_db] = override_get_db
    with TestClient(app) as test_client:
        yield test_client
    app.dependency_overrides.clear()
